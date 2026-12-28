import type { FastifyReply, FastifyRequest } from 'fastify';
import { requestLedgerContext } from '@/services/consent/request_ledger';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, {
  AccountParams,
  AccountSummary,
  PatchAccountBody,
  ProblemOrLegacyResponse,
  ProblemResponse,
  UserParams,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { findAccountById, updateAccountIfVersion, type AccountRow } from '@/services/accounts/account_store';
import { endMinorSession } from '@/services/auth/end_minor_session';
import { isMinor } from '@/services/minor';
import { readAccountSummary, readHeldItems } from '@/services/accounts/account_summary';
import { StaleAccountVersionError, writeExistingAccountState } from '@/services/accounts/onboard_account';
import { declareAccountDomain, isServedDomain } from '@/services/accounts/declare_domain';
import { resolveCaller, type Caller } from '@/services/authz/caller';
import { requestActor } from '@/utils/audit_actor';
import { publishItemEvents } from '@/utils/publish_item_event';
import {
  ACCOUNT_NOT_FOUND,
  accountsErrorHandler,
  accountAccess,
  checkAgeGates,
  PERMISSIONS_UNAVAILABLE,
  etagFor,
  isOnboardingOrg,
  parseIfMatch,
  sendRefusal,
  type Refusal,
} from './_account_access';
import { accountIdOf, routeVariant, type AccountRouteOptions } from './_route_variant';

type PatchRequest = FastifyRequest<{ Params: AccountParams | UserParams; Body: PatchAccountBody }>;

const IfMatchHeaders = z.looseObject({
  'if-match': z
    .string()
    .optional()
    .meta({ description: 'The ETag from the last read of this account. Required.' }),
});

/**
 * PATCH /api/v1/users/{user_id} — change account state: age, and the declared
 * domains.
 *
 * JSON Merge Patch. `If-Match` is required: 428 without it, 412 when the
 * account changed since it was read. The owner changes their own account; an
 * org only an account it onboarded, and never its domains. An age that turns a
 * person adult promotes the drafts it unblocks, as `/admin/participant` does.
 * A declared domain is added, never removed, and tags the account from the
 * domain's default aggregator.
 */
export const update_account: FastifyPluginAsyncZod<AccountRouteOptions> = async (fastify, options) => {
  const variant = routeVariant(options, { current: 'updateUser', legacy: 'updateAccount' });
  fastify.route({
    method: 'PATCH',
    url: options.legacy === true ? '/:account_id' : '/:user_id',
    config: { rbac: { owner: true, capability: 'profiles.onboard' } },
    ...variant.route,
    schema: {
      ...variant.schema,
      summary: 'Update one account',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [], csrfToken: [] }],
      params: options.legacy === true ? AccountParams : UserParams,
      headers: IfMatchHeaders,
      // JSON Merge Patch (RFC 7396); plain application/json is accepted too.
      consumes: ['application/merge-patch+json', 'application/json'],
      body: PatchAccountBody,
      response: {
        200: AccountSummary,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemResponse,
        412: ProblemResponse,
        422: ProblemResponse,
        428: ProblemResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    handler: updateAccountHandler,
  });
};

/**
 * The account holder declaring their own under-18 age: the age is stored and
 * the session ends, as `POST /consent/u18/dob` did, so a reload cannot sign the
 * minor back in and provisioning refuses the account (`MINOR_ACCOUNT`). Only
 * an unknown age is recorded: a recorded adult age never turns into a
 * minor's. An org's declaration is refused and not stored.
 */
async function recordOwnMinorAge(
  request: PatchRequest,
  reply: FastifyReply,
  caller: Caller,
  account: AccountRow,
  age: number,
): Promise<void> {
  if (caller.kind !== 'owner' || caller.account_id !== account.id || caller.subject_identity_id !== undefined) return;
  if (account.age !== null && !isMinor(account.age)) return;
  if (account.age === null) {
    const applied = await updateAccountIfVersion(account.id, account.version, { age }, requestActor(request));
    if (!applied) return;
  }
  await endMinorSession(request, reply);
}

const STALE = { status: 412, error: 'PRECONDITION_FAILED', message: 'the account changed since it was read' };

async function updateAccountHandler(request: PatchRequest, reply: FastifyReply) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendRefusal(request, reply, {
      status: 400,
      error: 'MISSING_ACTING_ORG',
      message: 'x-acting-org-id header is required',
    });
  }
  const access = accountAccess(caller, request.log);
  const account = await findAccountById(accountIdOf(request.params));
  const visible = account ? await access.canSee(account) : false;
  if (visible === 'unavailable') return sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
  if (!account || !visible) return sendRefusal(request, reply, ACCOUNT_NOT_FOUND);
  if (caller.kind === 'org' && !isOnboardingOrg(caller, account)) {
    return sendRefusal(request, reply, {
      status: 403,
      error: 'ACCOUNT_NOT_OWNED_BY_ORG',
      message: 'only the org that onboarded this account can change it',
    });
  }

  const ifMatch = parseIfMatch(request.headers['if-match']);
  if (ifMatch.kind === 'missing') {
    return sendRefusal(request, reply, {
      status: 428,
      error: 'PRECONDITION_REQUIRED',
      message: 'If-Match with the account ETag is required',
    });
  }
  if (ifMatch.kind === 'version' && ifMatch.version !== account.version) return sendRefusal(request, reply, STALE);

  const { age, domains } = request.body;
  if (domains !== undefined) {
    const refusal = checkDomains(caller, account, domains);
    if (refusal) return sendRefusal(request, reply, refusal);
  }
  if (age !== undefined) {
    const gate = await checkAgeGates({
      effectiveAge: age,
      withConsent: false,
      network: '',
      domain: undefined,
      log: request.log,
    });
    if (gate) {
      if (gate.error === 'U18_NOT_ALLOWED') await recordOwnMinorAge(request, reply, caller, account, age);
      return sendRefusal(request, reply, gate);
    }
  }

  // Read the held profiles first: it fills this request's custody cache, so an
  // org tree that cannot answer refuses the call before anything is written.
  if ((await readHeldItems(account.id, access.scope)) === 'unavailable') {
    return sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
  }

  if (age !== undefined) {
    let written: Awaited<ReturnType<typeof writeExistingAccountState>>;
    try {
      written = await writeExistingAccountState({
        account,
        age,
        compliance: undefined,
        network: '',
        channel: 'self',
        actor: requestActor(request),
        ledger: requestLedgerContext(request),
        expectedVersion: account.version,
      });
    } catch (err) {
      if (err instanceof StaleAccountVersionError) return sendRefusal(request, reply, STALE);
      request.log.error({ err }, 'account update failed');
      return sendRefusal(request, reply, {
        status: 500,
        error: 'ACCOUNT_UPDATE_FAILED',
        message: 'the account could not be updated',
      });
    }
    // After the transaction commits, never inside it.
    await publishItemEvents(written.promotedDrafts, 'upsert', request.log);
  }
  for (const domain of domains ?? []) {
    await declareAccountDomain(db, { accountId: account.id, domain, actor: requestActor(request), log: request.log });
  }

  const [summary, updated] = await Promise.all([readAccountSummary(account.id, access.scope), findAccountById(account.id)]);
  if (summary === 'unavailable') return sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
  return reply
    .code(200)
    .header('etag', etagFor(updated?.version ?? account.version + 1))
    .send(summary);
}

/** Only the owner declares the account's own domains, and only served ones. */
function checkDomains(caller: Caller, account: AccountRow, domains: string[]): Refusal | null {
  if (caller.kind !== 'owner' || caller.account_id !== account.id) {
    return { status: 403, error: 'DOMAINS_OWNER_ONLY', message: "only the account holder declares the account's domains" };
  }
  const unserved = domains.filter((domain) => !isServedDomain(domain));
  if (unserved.length > 0) {
    return { status: 400, error: 'UNSERVED_DOMAIN', message: `Not served: ${unserved.join(', ')}` };
  }
  return null;
}
