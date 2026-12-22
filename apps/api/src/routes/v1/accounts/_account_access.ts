import type { FastifyBaseLogger, FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import type { AccountConsent } from '@dpg/schemas';
import type { AccountRow } from '@/services/accounts/account_store';
import type { Caller } from '@/services/authz/caller';
import type { ComplianceEntry } from '@/services/participant_consent';
import { sendProblem } from '@/utils/problem';
import { holdsAnyProfileOf } from '@/routes/v1/admin/_participant_items';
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
}

export const sendRefusal = (request: FastifyRequest, reply: FastifyReply, r: Refusal) =>
  sendProblem(request, reply, r.status, r.error, r.message);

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

/** The custodian an org caller's held-profile lists are limited to; none for a network-wide caller. */
export const custodianScope = (caller: OrgCaller): string | undefined =>
  isNetworkWide(caller) ? undefined : caller.org_id;

/** Whether the caller may write account state (age, account consent): the onboarding org. */
export const isOnboardingOrg = (caller: OrgCaller, account: AccountRow): boolean =>
  isNetworkWide(caller) || account.onboardedByOrgId === caller.org_id;

/**
 * Whether the caller sees the account at all: the owner sees their own; an org
 * sees an account it onboarded or holds a profile of. Anything else is a 404.
 */
export async function canSeeAccount(caller: Caller, account: AccountRow): Promise<boolean> {
  if (account.accountType !== 'participant') return false;
  if (caller.kind === 'owner') return caller.account_id === account.id;
  return isOnboardingOrg(caller, account) || holdsAnyProfileOf(account.id, caller.org_id);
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

/** The account's ETag: its row version, quoted (RFC 9110 strong validator). */
export const etagFor = (version: number): string => `"${version}"`;

/**
 * Reads `If-Match`. `missing` is a 428; a value naming no version, or several
 * values, never matches and is a 412.
 */
export function parseIfMatch(header: string | string[] | undefined): { kind: 'missing' } | { kind: 'version'; version: number | null } {
  if (header === undefined || (typeof header === 'string' && header.trim() === '')) return { kind: 'missing' };
  if (Array.isArray(header)) return { kind: 'version', version: null };
  const match = /^(?:W\/)?"(\d{1,9})"$/.exec(header.trim());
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
