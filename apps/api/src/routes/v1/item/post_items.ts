import type { FastifyReply, FastifyRequest } from 'fastify';
import { withdrawnConsentRefusal } from '@/services/consent/account_consent_gate';
import { isMinorProfile } from '@/services/minor_profile';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { and, eq } from 'drizzle-orm';
import z, {
  CreateItemsBody,
  PreconditionRequiredResponse,
  ProblemOrLegacyResponse,
  ProblemResponse,
  ProblemWithErrors,
  WrittenItemResponse,
} from '@dpg/schemas';
import { items } from '@dpg/database';
import { findAccountById, findChildIdentityOfAccount } from '@/services/accounts/account_store';
import { serialiseItem } from '@/services/items/read_items';
import { resolveCaller, type Caller } from '@/services/authz/caller';
import { assertNoHeldProfile, type DbOrTx } from '@/services/item_service';
import type { IdempotencyScope } from '@/services/idempotency';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { toResourceError, withContactsToCheck } from './_item_write';
import { isServedDomainBinding } from '@/utils/served_domain_guard';
import { sendProblem } from '@/utils/problem';
import {
  ACCOUNT_NOT_FOUND,
  accountsErrorHandler,
  etagFor,
  isOnboardingOrg,
  sendRefusal,
  type Refusal,
} from '@/routes/v1/accounts/_account_access';
import {
  createProfile,
  mapCreateItemError,
  selfCreateNeedsConsent,
  subjectFieldsError,
  subjectValuesError,
  type CreatedItem,
  type ProfileCreateInput,
} from './_item_create';
import { COORDINATOR_REQUIRED, custodianOfNewProfile } from '@/services/authz/profile_reach';

type PostItemsRequest = FastifyRequest<{ Body: CreateItemsBody }>;

const ReplayedItem = z.object({ item_id: z.string(), version: z.number().int() });

/**
 * POST /api/v1/items (I1, signals-dpg#1060): create a profile.
 *
 * The signed-in owner creates their own (D10: a guardian creates a minor's,
 * with `subject_birth_year`). An org caller (coordinator, QR form, service)
 * names the account with `account_id`, and the caller's org becomes the
 * custodian. Capability for org callers is checked by `auth_middleware`.
 */
export const post_items: FastifyPluginAsyncZod = async (fastify) => {
  const base = fastify.prefix;
  fastify.route({
    method: 'POST',
    url: '',
    config: { rbac: { owner: true, capability: 'profiles.onboard', narrowed_service: true }, subject_scope_allowed: true },
    schema: {
      operationId: 'createItems',
      tags: ['items'],
      summary: 'Create a profile for the signed-in owner, or for an account an org acts for',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      headers: IdempotencyHeaders,
      body: CreateItemsBody,
      response: {
        201: WrittenItemResponse,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemResponse,
        409: ProblemWithErrors,
        422: ProblemWithErrors.describe(
          'A rule failed. `consent_required`: `profile_creation` consent is missing, or the owner withdrew platform terms or privacy consent on this network.',
        ),
        428: PreconditionRequiredResponse,
        429: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    // A replayed response (Idempotency-Key) carries the stored body only; its
    // Location and ETag are rebuilt from it, as on the first response.
    preSerialization: async (_request, reply, payload) => {
      if (reply.getHeader('idempotent-replayed') === 'true' && reply.statusCode < 300) {
        const replayed = ReplayedItem.safeParse(payload);
        if (replayed.success) {
          reply
            .header('location', `${base}/${replayed.data.item_id}`)
            .header('etag', etagFor(replayed.data.version));
        }
      }
      return payload;
    },
    handler: withIdempotencyKey<PostItemsRequest>(
      'items.create',
      (request, reply, scope) => postItemsHandler(request, reply, scope, base),
      {
        refusal: (request, reply) => (status, error, message) =>
          sendProblem(request, reply, status, error, message),
      },
    ),
  });
};

/** Who owns the new profile and how it is recorded, or why the request is refused. */
type Plan = Pick<
  ProfileCreateInput<unknown>,
  'ownerId' | 'consentUserId' | 'custodian' | 'sourceId' | 'consent' | 'subjectIdentity'
>;

async function postItemsHandler(
  request: PostItemsRequest,
  reply: FastifyReply,
  idemScope: IdempotencyScope | null,
  base: string,
): Promise<FastifyReply> {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendRefusal(request, reply, {
      status: 400,
      error: 'MISSING_ACTING_ORG',
      message: 'x-acting-org-id header is required',
    });
  }
  const { account_id, source_id, channel, ...body } = request.body;

  if (!isServedDomainBinding(body.item_network, body.item_domain)) {
    return sendRefusal(request, reply, {
      status: 400,
      error: 'UNSERVED_DOMAIN_BINDING',
      message: `This API instance does not serve "${body.item_network}/${body.item_domain}".`,
    });
  }

  const plan =
    caller.kind === 'owner'
      ? await ownerPlan(request, caller, { account_id, source_id, channel }, body)
      : await orgPlan(caller, { account_id, source_id, channel }, body);
  if ('status' in plan) return sendRefusal(request, reply, plan);
  const withdrawn = await withdrawnConsentRefusal(plan.ownerId, body.item_network);
  if (withdrawn) return sendRefusal(request, reply, withdrawn);

  const { custodian } = plan;
  const outcome = await createProfile(request, {
    body,
    ...plan,
    idemScope,
    beforeInsert:
      custodian === undefined
        ? undefined
        : (tx) =>
            assertNoHeldProfile(tx, {
              created_by: plan.ownerId,
              item_network: body.item_network,
              item_domain: body.item_domain,
              item_type: body.item_type,
              custodian,
            }),
    response: async (tx, created) => {
      return readCreated(tx, created);
    },
  });

  if (outcome.ok) {
    return reply
      .code(201)
      .header('location', `${base}/${outcome.created.itemId}`)
      .header('etag', etagFor(outcome.body.version))
      .send(outcome.body);
  }
  if (outcome.reason === 'partition_failed') {
    return sendRefusal(request, reply, {
      status: 500,
      error: 'PARTITION_SETUP_FAILED',
      message: 'Failed to prepare storage for item type',
    });
  }
  const mapped = mapCreateItemError(outcome.err, request.log, body);
  const { status, errors } = toResourceError(mapped.status, mapped.body);
  return sendProblem(request, reply, status, mapped.body.error, mapped.body.message, errors);
}

const FIELD_NOT_ALLOWED = (field: string): Refusal => ({
  status: 400,
  error: 'FIELD_NOT_ALLOWED',
  message: `${field} is sent only by a caller acting for an org`,
});

/** The body fields that say who the profile is for and where it came from. */
type Routing = Pick<CreateItemsBody, 'account_id' | 'source_id' | 'channel'>;
type ProfileBody = Omit<CreateItemsBody, keyof Routing>;

async function ownerPlan(
  request: FastifyRequest,
  caller: Extract<Caller, { kind: 'owner' }>,
  routing: Routing,
  body: ProfileBody,
): Promise<Plan | Refusal> {
  const self = caller.account_id;
  // An owner creates only their own profile; naming anyone else's account is
  // answered as an account they cannot see.
  if (routing.account_id !== undefined && routing.account_id !== self) return ACCOUNT_NOT_FOUND;
  if (routing.source_id !== undefined) return FIELD_NOT_ALLOWED('source_id');
  if (routing.channel !== undefined) return FIELD_NOT_ALLOWED('channel');

  const scoped = caller.subject_identity_id === undefined ? null : await scopedSubject(self, caller.subject_identity_id, body);
  if (scoped && 'status' in scoped) return scoped;

  const subject = await subjectFieldsError(request, body, false);
  if (subject) return { status: subject.status, error: subject.body.error, message: subject.body.message };

  // A child session never records consent: the profile is saved as a draft,
  // and the guardian accepts as themselves before it goes live. A consent
  // block sent from the child session is ignored.
  if (scoped) return { ownerId: self, consentUserId: self, consent: { kind: 'none' }, subjectIdentity: scoped };

  // A guardian creating their ward's profile gives no consent inline: it stays
  // draft, and the guardian sign-off records consent and lets it go live.
  if (isMinorProfile({ subject_birth_year: body.subject_birth_year ?? null })) {
    return { ownerId: self, consentUserId: self, consent: { kind: 'none' } };
  }

  // The UI's consent gate is client-side only, so this is the server-side one.
  if (!body.consent && (await selfCreateNeedsConsent(body))) {
    return {
      status: 422,
      error: 'CONSENT_REQUIRED',
      message: 'profile_creation consent is required to create this item',
    };
  }
  return {
    ownerId: self,
    consentUserId: self,
    consent: { kind: 'self' },
  };
}

const SUBJECT_SCOPE_MISMATCH: Refusal = {
  status: 422,
  error: 'SUBJECT_SCOPE_MISMATCH',
  message: 'A profile created in a child session is about that child; do not send subject_contact.',
};

/**
 * A child session creates only a profile about that child: the server links
 * the subject row to the session's identity row and its sign-in contact, so
 * the client names no contact, and the birth year must be a minor's.
 */
async function scopedSubject(
  guardianId: string,
  identityId: string,
  body: ProfileBody,
): Promise<NonNullable<ProfileCreateInput<unknown>['subjectIdentity']> | Refusal> {
  if (body.subject_contact != null) return SUBJECT_SCOPE_MISMATCH;
  if (body.subject_birth_year == null) {
    return {
      status: 422,
      error: 'SUBJECT_BIRTH_YEAR_REQUIRED',
      message: 'A profile created in a child session needs subject_birth_year.',
    };
  }
  const row = await findChildIdentityOfAccount(identityId, guardianId);
  if (!row?.subjectContactId) return SUBJECT_SCOPE_MISMATCH;
  return { identityId: row.id, contactId: row.subjectContactId };
}

async function orgPlan(
  caller: Extract<Caller, { kind: 'org' }>,
  routing: Routing,
  body: ProfileBody,
): Promise<Plan | Refusal> {
  const { account_id: accountId, source_id: sourceId } = routing;
  if (accountId === undefined) return ACCOUNT_NOT_FOUND;
  const custodian = custodianOfNewProfile(caller);
  if (custodian === null) return COORDINATOR_REQUIRED;
  const account = z.uuid().safeParse(accountId).success ? await findAccountById(accountId) : null;
  if (account?.accountType !== 'participant') return ACCOUNT_NOT_FOUND;

  // No under-18 refusal for org callers: a minor's profile is created and
  // stays draft until the guardian gate lets it go live.
  const subject = await subjectValuesError(body);
  if (subject) return { status: subject.status, error: subject.body.error, message: subject.body.message };

  return {
    ownerId: account.id,
    consentUserId: account.id,
    custodian,
    ...(sourceId === undefined ? {} : { sourceId }),
    // Consent for the person is recorded only by the org that onboarded the
    // account, or a network service (as account consent on `/accounts`). Any
    // other org's profile is created draft, and the person accepts later.
    consent: isOnboardingOrg(caller, account)
      ? { kind: 'participant', channel: caller.via === 'narrowed' ? 'link' : (routing.channel ?? 'bulk') }
      : { kind: 'none' },
  };
}

/** Reads the new row back inside the create transaction, as the 201 body. */
async function readCreated(tx: DbOrTx, created: CreatedItem) {
  const [row] = await tx
    .select()
    .from(items)
    .where(
      and(
        eq(items.item_network, created.itemNetwork),
        eq(items.item_domain, created.itemDomain),
        eq(items.item_id, created.itemId),
      ),
    )
    .limit(1);
  if (!row) throw new Error('created item not found in its own transaction');
  // `item_state` is stored with private fields already masked, and the
  // response schema drops the private blob and the internal columns.
  return withContactsToCheck(serialiseItem(row), created.contactsToCheck);
}
