import type { FastifyBaseLogger, FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import type { AccountConsent, ProblemError } from '@dpg/schemas';
import type { AccountRow } from '@/services/accounts/account_store';
import { assertCustody, type Caller, type CustodyCheck } from '@/services/authz/caller';
import { readHeldItems, type CustodyFilter, type HeldItemScope } from '@/services/accounts/account_summary';
import { isOnboardingAccount } from '@/services/accounts/onboarding_reach';
import type { ComplianceEntry } from '@/services/participant_consent';
import { sendProblem } from '@/utils/problem';
import { resolveConsentVersion } from '@/services/consent_version';
import { guardianConsentRequired, isMinor } from '@/services/minor';
import { getNetworkConfigById } from '@/network_configs';

/** Shared by the accounts routes: who the caller is and what it may see. */

export type OrgCaller = Extract<Caller, { kind: 'org' }>;

/** A refusal: exactly the problem the route sends. */
export interface Refusal {
  status: number;
  error: string;
  message: string;
  errors?: ProblemError[];
}

export const sendRefusal = (request: FastifyRequest, reply: FastifyReply, r: Refusal) =>
  sendProblem(request, reply, r.status, r.error, r.message, r.errors);

export const ACCOUNT_NOT_FOUND: Refusal = {
  status: 404,
  error: 'ACCOUNT_NOT_FOUND',
  message: 'No account with this id is visible to the caller.',
};

/**
 * The org a create or search acts for. A signed-in owner is refused: accounts
 * are created and looked up by orgs, and a cookie session always resolves as
 * the owner, whatever org header it sends.
 */
export function requireOrgCaller(caller: Caller | { kind: 'none' }): OrgCaller | Refusal {
  if (caller.kind === 'org') return caller;
  if (caller.kind === 'owner') {
    return { status: 403, error: 'ORG_CALLER_REQUIRED', message: 'This route acts for an org, not a signed-in person.' };
  }
  return { status: 400, error: 'MISSING_ACTING_ORG', message: 'x-acting-org-id header is required' };
}

export const isRefusal = (v: object): v is Refusal => 'status' in v && 'error' in v;

/**
 * A `network_service` org acting through its own service token keeps the
 * network-wide scope of the compatibility window (spec decision 10); every
 * other org caller is held to its own org.
 */
export const isNetworkWide = (caller: OrgCaller): boolean =>
  caller.org_type === 'network_service' && caller.via === 'service';

/** Whether the caller may write account state: a network-wide service, or the org that onboarded the account. */
export const isOnboardingOrg = (caller: OrgCaller, account: AccountRow): boolean =>
  isNetworkWide(caller) || isOnboardingAccount(caller, account);

export const PERMISSIONS_UNAVAILABLE: Refusal = {
  status: 503,
  error: 'PERMISSIONS_UNAVAILABLE',
  message: 'The org tree could not be read; try again.',
};

/** `assertCustody` for an org caller, memoised per custodian for the request it is built for. */
export function custodyFilter(caller: OrgCaller, log: FastifyBaseLogger): CustodyFilter {
  const memo = new Map<string, Promise<CustodyCheck>>();
  return ({ custodian_org_id, custodian_coordinator_id }) => {
    const key = `${custodian_org_id}:${custodian_coordinator_id}`;
    let check = memo.get(key);
    if (check === undefined) {
      check = assertCustody(caller, { custodian_org_id, custodian_coordinator_id, created_by: '' }, log);
      memo.set(key, check);
    }
    return check;
  };
}

/**
 * What one request's caller may see of an account: the held-profile scope
 * (the owner every profile, a child session only that child's, an org those
 * it reaches, never a minor's), and
 * whether the account itself is visible. An org sees an account it onboarded
 * or holds a visible profile of; `unavailable` when the org tree cannot answer.
 */
export function accountAccess(caller: Caller, log: FastifyBaseLogger) {
  const scope: HeldItemScope =
    caller.kind === 'owner'
      ? {
          includeMinorProfiles: true,
          ...(caller.subject_identity_id === undefined ? {} : { subjectIdentityId: caller.subject_identity_id }),
        }
      : { custody: custodyFilter(caller, log), includeMinorProfiles: false };
  const canSee = async (account: AccountRow): Promise<boolean | 'unavailable'> => {
    if (account.accountType !== 'participant') return false;
    if (caller.kind === 'owner') return caller.account_id === account.id;
    if (isOnboardingOrg(caller, account)) return true;
    const held = await readHeldItems(account.id, scope);
    return held === 'unavailable' ? 'unavailable' : held.length > 0;
  };
  return { scope, canSee };
}

/**
 * The consent payload: terms and privacy go together, once each, and each names
 * the document version in force (an unconfigured document is skipped, as the
 * ledger writer skips it).
 */
export async function checkConsents(
  consents: readonly AccountConsent[] | undefined,
  network: string,
): Promise<Refusal | null> {
  if (consents === undefined || consents.length === 0) return null;
  const types = new Set(consents.map((c) => c.type));
  if (types.size !== consents.length || types.size !== 2) {
    return {
      status: 422,
      error: 'USER_LEVEL_INCOMPLETE',
      message: 'platform_terms and privacy must be sent together, once each',
    };
  }
  for (const consent of consents) {
    const category = consent.type === 'platform_terms' ? 'terms' : 'privacy';
    const current = await resolveConsentVersion({ network, category });
    if (current !== null && current !== consent.version) {
      return {
        status: 422,
        error: 'CONSENT_VERSION_MISMATCH',
        message: `${consent.type} version ${consent.version} is not the current version`,
      };
    }
  }
  return null;
}

/**
 * The age gates, before any write. A minor's account is never created or aged
 * by these routes (#1061 brings guardian sign-off); on a guardian-gated domain,
 * account consent needs a known adult age.
 */
export async function checkAgeGates(input: {
  effectiveAge: number | null;
  withConsent: boolean;
  network: string;
  domain: string | undefined;
  log: FastifyBaseLogger;
}): Promise<Refusal | null> {
  const { effectiveAge, withConsent, network, domain, log } = input;
  if (effectiveAge !== null && isMinor(effectiveAge)) {
    return { status: 422, error: 'U18_NOT_ALLOWED', message: 'under-18 accounts cannot be created or updated here' };
  }
  if (!withConsent || effectiveAge !== null || domain === undefined) return null;
  let gated = false;
  try {
    gated = guardianConsentRequired(await getNetworkConfigById(network), domain);
  } catch (err) {
    log.warn({ err, network }, 'network config load failed during age gate check');
  }
  return gated ? { status: 422, error: 'AGE_REQUIRED', message: 'age is required with consent on this domain' } : null;
}

/** `consents[]` as the ledger writer's `compliance` entries. */
export function consentsToCompliance(consents: readonly AccountConsent[] | undefined): ComplianceEntry[] {
  return (consents ?? []).map((c) => ({
    key: c.type === 'platform_terms' ? 'user_terms' : 'user_privacy',
    value: true,
  }));
}

/**
 * The account's ETag: its row version, quoted (RFC 9110 strong validator). It
 * versions the account row only, not the held profiles or consent in the body.
 */
export const etagFor = (version: number): string => `"${version}"`;

export type IfMatch = { kind: 'missing' } | { kind: 'any' } | { kind: 'version'; version: number | null };

/**
 * `If-Match`, compared strongly (RFC 9110 §13.1.1): `*` matches any existing
 * account, a weak or malformed tag or a list matches nothing (412).
 */
export function parseIfMatch(header: string | string[] | undefined): IfMatch {
  if (header === undefined || (typeof header === 'string' && header.trim() === '')) return { kind: 'missing' };
  if (Array.isArray(header)) return { kind: 'version', version: null };
  const value = header.trim();
  if (value === '*') return { kind: 'any' };
  const match = /^"(\d{1,9})"$/.exec(value);
  return { kind: 'version', version: match?.[1] === undefined ? null : Number(match[1]) };
}

/** Body-validation and unexpected errors on the accounts routes, as problem details. */
export function accountsErrorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  if (error.validation) {
    return sendProblem(request, reply, 400, 'INVALID_REQUEST', error.message);
  }
  // Fastify's own client errors (malformed JSON, unsupported media type, body too large).
  const status = error.statusCode;
  if (status !== undefined && status >= 400 && status < 500) {
    return sendProblem(request, reply, status, 'INVALID_REQUEST', error.message);
  }
  request.log.error({ err: error }, 'accounts route failed');
  return sendProblem(request, reply, 500, 'INTERNAL_ERROR', 'The request could not be completed.');
}
