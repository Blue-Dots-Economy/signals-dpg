import type { FastifyReply, FastifyRequest } from 'fastify';
import { withdrawnConsentRefusal } from '@/services/consent/account_consent_gate';
import { requestLedgerContext } from '@/services/consent/request_ledger';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, {
  CreateAccountBody,
  CreateAccountResponse,
  ProblemOrLegacyResponse,
  ProblemResponse,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import type { AccountRow } from '@/services/accounts/account_store';
import { readAccountSummary } from '@/services/accounts/account_summary';
import {
  IDENTITY_MISMATCH,
  matchAccountByContact,
  notifyAggregatorInit,
  resolveOnboardingOwner,
  signUpAndOnboardUser,
  writeExistingAccountState,
  type SignUpResult,
} from '@/services/accounts/onboard_account';
import { resolveCaller } from '@/services/authz/caller';
import { saveResponse, type IdempotencyScope } from '@/services/idempotency';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { recordParticipantConsent } from '@/services/participant_consent';
import { isMinor } from '@/services/minor';
import { parseKnownPhone, parseMobilePhone } from '@/services/phone';
import { requestActor } from '@/utils/audit_actor';
import { publishItemEvents } from '@/utils/publish_item_event';
import { isServedDomainBinding } from '@/utils/served_domain_guard';
import {
  accountsErrorHandler,
  checkAgeGates,
  checkConsents,
  consentsToCompliance,
  accountAccess,
  PERMISSIONS_UNAVAILABLE,
  isOnboardingOrg,
  isRefusal,
  requireOrgCaller,
  sendRefusal,
  type OrgCaller,
  type Refusal,
} from './_account_access';
import { routeVariant, type AccountRouteOptions } from './_route_variant';
import { COORDINATOR_REQUIRED } from '@/services/authz/profile_reach';

type CreateRequest = FastifyRequest<{ Body: CreateAccountBody }>;

const ReplayedAccount = z.object({ account_id: z.string() });

/**
 * POST /api/v1/users — find or create the account for a phone or email.
 *
 * 201 when this call created it, 200 when it already existed; `Location` names
 * the account either way. A retry therefore returns the same account, and an
 * `Idempotency-Key` replays the first response. The account part of
 * `POST /admin/participant`, without the profile: that is a separate create.
 */
export const create_account: FastifyPluginAsyncZod<AccountRouteOptions> = async (fastify, options) => {
  const base = fastify.prefix;
  const variant = routeVariant(options, { current: 'createUser', legacy: 'createAccount' });
  fastify.route({
    method: 'POST',
    url: '',
    config: { rbac: { capability: 'profiles.onboard', narrowed_service: true } },
    ...variant.route,
    schema: {
      ...variant.schema,
      summary: 'Find or create an account by phone or email',
      security: [{ apiKeyAuth: [] }],
      headers: IdempotencyHeaders,
      body: CreateAccountBody,
      response: {
        200: CreateAccountResponse,
        201: CreateAccountResponse,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        409: ProblemResponse,
        // Also the shared idempotency helper's legacy body (IDEMPOTENCY_KEY_REUSED).
        422: ProblemOrLegacyResponse.describe(
          'A rule failed. `consent_required`: the account holder withdrew platform terms or privacy consent on this network; only they can give it again.',
        ),
        429: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    // A replayed response (Idempotency-Key) carries the stored body only; its
    // Location is rebuilt from the account id, as on the first response.
    preSerialization: async (_request, reply, payload) => {
      if (reply.getHeader('idempotent-replayed') === 'true' && reply.statusCode < 300) {
        const replayed = ReplayedAccount.safeParse(payload);
        if (replayed.success) reply.header('location', `${base}/${replayed.data.account_id}`);
      }
      return payload;
    },
    handler: withIdempotencyKey<CreateRequest>('accounts.create', (request, reply, scope) =>
      createAccountHandler(request, reply, scope, base),
    ),
  });
};

interface Contact {
  email_norm: string | null;
  phone_norm: string | null;
}

/** The phone in `+<country code><number>` form, and the lower-cased email. */
function normaliseContact(body: CreateAccountBody): Contact | Refusal {
  const email_norm = body.email?.trim().toLowerCase() ?? null;
  let phone_norm: string | null = null;
  if (body.phone_number !== undefined) {
    const phone = parseKnownPhone(body.phone_number);
    if (!phone.ok) return { status: 422, error: 'INVALID_PHONE', message: phone.error.message };
    phone_norm = phone.value;
  }
  if (email_norm === null && phone_norm === null) {
    return { status: 422, error: 'MISSING_IDENTIFIER', message: 'either email or phone_number is required' };
  }
  return { email_norm, phone_norm };
}

async function createAccountHandler(
  request: CreateRequest,
  reply: FastifyReply,
  scope: IdempotencyScope | null,
  base: string,
): Promise<FastifyReply> {
  const org = requireOrgCaller(resolveCaller(request));
  if (isRefusal(org)) return sendRefusal(request, reply, org);
  const body = request.body;

  const contact = normaliseContact(body);
  if (isRefusal(contact)) return sendRefusal(request, reply, contact);
  if (!isServedDomainBinding(body.network, body.domain)) {
    return sendRefusal(request, reply, {
      status: 422,
      error: 'DOMAIN_NOT_SERVED',
      message: `this instance does not serve ${body.network}/${body.domain}`,
    });
  }
  const consentFailure = await checkConsents(body.consents, body.network);
  if (consentFailure) return sendRefusal(request, reply, consentFailure);

  const match = await matchAccountByContact(contact.email_norm, contact.phone_norm);
  if (match.kind === 'mismatch') return sendRefusal(request, reply, IDENTITY_MISMATCH);
  const outcome = match.account
    ? await findExisting(request, org, match.account)
    : await createNew(request, org, contact);
  if (isRefusal(outcome)) return sendRefusal(request, reply, outcome);

  const summary = await readAccountSummary(outcome.account_id, accountAccess(org, request.log).scope);
  if (summary === 'unavailable') return sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
  const status = outcome.created ? 201 : 200;
  const responseBody: CreateAccountResponse = { ...summary, created: outcome.created };
  // Stored before the reply: a concurrent request with the same key then
  // conflicts here and is answered with this response.
  await saveResponse(db, scope, status, responseBody);
  return reply.code(status).header('location', `${base}/${outcome.account_id}`).send(responseBody);
}

type Outcome = { account_id: string; created: boolean };

/**
 * An existing account: found as-is, or, when the caller sends age or consent,
 * updated first. Those are account state, so only the onboarding org writes
 * them; the gates run after that check so another org learns nothing more.
 */
async function findExisting(
  request: CreateRequest,
  org: OrgCaller,
  existing: AccountRow,
): Promise<Outcome | Refusal> {
  const body = request.body;
  const writes = body.age !== undefined || (body.consents?.length ?? 0) > 0;
  const onboarding = isOnboardingOrg(org, existing);
  // A stored minor's age is refused to the onboarding org, as `/admin/participant`
  // does; another org learns nothing more than the id (minor status stays private).
  if (onboarding && existing.age !== null && isMinor(existing.age) && body.age === undefined) {
    return { status: 422, error: 'U18_NOT_ALLOWED', message: 'under-18 accounts cannot be onboarded here' };
  }
  if (!writes) return { account_id: existing.id, created: false };
  if (!onboarding) {
    return {
      status: 403,
      error: 'ACCOUNT_NOT_OWNED_BY_ORG',
      message: 'age and account consent can be written only by the org that onboarded this account',
    };
  }
  // After the holder withdrew terms or privacy, only the holder gives it again
  // (#1061 §2g); an org's write on the account waits until then.
  const withdrawn = await withdrawnConsentRefusal(existing.id, body.network);
  if (withdrawn) return withdrawn;
  const gate = await checkAgeGates({
    effectiveAge: body.age ?? existing.age,
    withConsent: (body.consents?.length ?? 0) > 0,
    network: body.network,
    domain: body.domain,
    log: request.log,
  });
  if (gate) return gate;

  let written: Awaited<ReturnType<typeof writeExistingAccountState>>;
  try {
    written = await writeExistingAccountState({
      account: existing,
      age: body.age,
      compliance: consentsToCompliance(body.consents),
      network: body.network,
      channel: body.channel,
      actor: requestActor(request),
      ledger: requestLedgerContext(request),
    });
  } catch (err) {
    request.log.error({ err }, 'account age/consent update failed');
    return { status: 500, error: 'CONSENT_WRITE_FAILED', message: 'failed to record account state' };
  }
  // After the transaction commits, never inside it.
  await publishItemEvents(written.promotedDrafts, 'upsert', request.log);
  return { account_id: existing.id, created: false };
}

/** A new account: the contact, account and consent rows, then the realm identity. */
async function createNew(
  request: CreateRequest,
  org: OrgCaller,
  contact: Contact,
): Promise<Outcome | Refusal> {
  const body = request.body;
  if (body.phone_number === undefined) {
    return {
      status: 422,
      error: 'PHONE_REQUIRED_FOR_NEW_ACCOUNT',
      message: 'phone_number is required to create an account',
    };
  }
  const mobile = parseMobilePhone(body.phone_number);
  if (!mobile.ok) return { status: 422, error: 'INVALID_PHONE', message: mobile.error.message };
  const gate = await checkAgeGates({
    effectiveAge: body.age ?? null,
    withConsent: (body.consents?.length ?? 0) > 0,
    network: body.network,
    domain: body.domain,
    log: request.log,
  });
  if (gate) return gate;

  const owner = resolveOnboardingOwner(org, body.network, body.domain, request.log);
  if ('refusal' in owner) {
    // `domain` is required by the body schema, so only the coordinator can be missing.
    return owner.refusal === 'coordinator'
      ? COORDINATOR_REQUIRED
      : { status: 422, error: 'DOMAIN_REQUIRED', message: 'domain is required' };
  }

  const now = new Date();
  const actor = requestActor(request);
  const result = await signUpAndOnboardUser({
    email_norm: contact.email_norm,
    name: body.name,
    fields: {
      phone_norm: contact.phone_norm,
      age: body.age,
      owner: owner.owner,
      onboarded_by_default: owner.onboarded_by_default,
      channel: body.channel,
      source_id: body.source_id,
      domain: body.domain,
      now,
    },
    log: request.log,
    actor,
    withinTx: async (tx, user_id) => {
      await recordParticipantConsent(tx, {
        compliance: consentsToCompliance(body.consents),
        userId: user_id,
        network: body.network,
        brand: null,
        channel: body.channel,
        acceptedAt: now,
        actor,
        ledger: requestLedgerContext(request),
      });
    },
  });
  if (!result.ok) {
    // A concurrent create for the same contact won the unique index: answer as
    // found. A conflict with no local account is another identity's contact.
    if (result.statusCode === 409) {
      const raced = await matchAccountByContact(contact.email_norm, contact.phone_norm);
      if (raced.kind === 'mismatch') return IDENTITY_MISMATCH;
      if (raced.account) return findExisting(request, org, raced.account);
    }
    return signUpRefusal(result);
  }

  notifyAggregatorInit({
    log: request.log,
    actingOrgId: org.org_id,
    userId: result.user_id,
    network: body.network,
    domain: body.domain,
  });
  return { account_id: result.user_id, created: true };
}

/** The sign-up failure as this resource's error: a taken contact, Keycloak down, or a write failure. */
function signUpRefusal(result: Extract<SignUpResult, { ok: false }>): Refusal {
  if (result.statusCode === 409) {
    return { status: 409, error: 'IDENTITY_CONFLICT', message: 'this phone or email belongs to another identity' };
  }
  if (result.error === 'ONBOARD_FAILED' || result.statusCode < 500) {
    return { status: result.statusCode, error: result.error, message: result.message };
  }
  return { status: 503, error: 'IDENTITY_UNAVAILABLE', message: 'the identity provider could not create the account' };
}
