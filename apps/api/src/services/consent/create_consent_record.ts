/**
 * Records one consent for `POST /consent-records` (C1): who may record it,
 * the server-side variant, version and actor, and what it changes on the
 * profile. The route maps the outcome to a response.
 *
 * @module apps/api/services/consent/create_consent_record
 */
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { CreateConsentRecordBody } from '@dpg/schemas';
import { item_actions } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { assertCustody, type Caller } from '@/services/authz/caller';
import { findAccountById, type AccountRow } from '@/services/accounts/account_store';
import { accountAccess } from '@/routes/v1/accounts/_account_access';
import { readItemById, type ItemReadRow } from '@/services/items/item_list_query';
import { isMinorProfile, lockProfileOwner } from '@/services/minor_profile';
import { guardianConsentRequired, isMinor } from '@/services/minor';
import { getNetworkConfigById } from '@/network_configs';
import type { NetworkConfigDocument } from '@dpg/schemas';
import { isEligibleGuardian, readGuardianFacts } from '@/services/guardian_eligibility';
import { hasAcceptedTermsAndPrivacy } from '@/services/consent_acceptance';
import { promoteItemOnProfileConsent } from '@/services/item_service';
import { writePauseTransition } from '@/services/items/change_lifecycle';
import {
  checkConsentVersion,
  latestConsent,
  recordConsent,
  type ConsentChannel,
  type ConsentInsert,
  type ConsentKey,
  type ConsentRow,
  type ConsentVariant,
} from './ledger';
import type { DbOrTx } from '@/services/db_types';
import { CONSENT_WITHDRAWN, accountConsentWithdrawn } from './account_consent_gate';

export type ConsentRefusal = {
  ok: false;
  status: number;
  error: string;
  message: string;
  current_version?: number;
};

/** A lifecycle change the write made, to publish after commit. */
export interface ItemChange {
  item_id: string;
  item_network: string;
  item_domain: string;
  item_type: string;
}

export type ConsentRecorded = {
  ok: true;
  row: ConsentRow;
  /** Set when a given profile consent left the profile a draft because the live limit is full. */
  message?: string;
  changed?: ItemChange;
  /** True when the same consent was already current: no row was written (spec §2f). */
  existing?: boolean;
};

export interface ConsentWriteContext {
  caller: Caller;
  /** `account:<uuid>` or `service:<client_id>`, from the verified request. */
  actor: string;
  /** The guardian code was checked for this request (a child session's write). */
  guardianApproved: boolean;
  idempotencyKey: string | null;
  log: FastifyBaseLogger;
  /**
   * Where the rows go: the request's transaction, so the idempotent answer is
   * stored with them, or `db`. Reads that depend on earlier entries of a batch
   * use it too.
   */
  exec?: DbOrTx;
}

/** API category name to the ledger's. */
const LEDGER_CATEGORY = {
  platform_terms: 'terms',
  privacy: 'privacy',
  profile_creation: 'profile_creation',
  action: 'action',
} as const;

const LIVE_LIMIT_MESSAGE =
  'Live profile limit reached. This profile has stayed a draft. Pause or retire any live profile to publish it.';

const refuse = (status: number, error: string, message: string): ConsentRefusal => ({ ok: false, status, error, message });

const ACCOUNT_NOT_FOUND = refuse(404, 'ACCOUNT_NOT_FOUND', 'No account with this id is within reach.');
const ITEM_NOT_FOUND = refuse(404, 'ITEM_NOT_FOUND', 'No profile with this id is within reach.');
const ACTION_NOT_FOUND = refuse(404, 'ACTION_NOT_FOUND', 'No action with this id involves this profile.');
const UNAVAILABLE = refuse(503, 'PERMISSIONS_UNAVAILABLE', 'Permissions could not be checked; try again shortly.');

/** Field rules the schema cannot express: which ids each category needs. */
export function shapeRefusal(body: CreateConsentRecordBody): ConsentRefusal | null {
  const invalid = (message: string) => refuse(400, 'VALIDATION_FAILED', message);
  if (body.decision === 'given' && body.version === undefined) return invalid('version is required when consent is given.');
  const accountLevel = body.category === 'platform_terms' || body.category === 'privacy';
  if (accountLevel) {
    if (body.item_id || body.action_id || body.action_type || body.stage) {
      return invalid('item_id, action_id, action_type and stage are not used for account consent.');
    }
    return null;
  }
  if (!body.item_id) return invalid('item_id is required for this category.');
  if (body.category === 'profile_creation') {
    if (body.action_id || body.action_type || body.stage) {
      return invalid('action_id, action_type and stage are only used for action consent.');
    }
    return null;
  }
  if (!body.action_type || !body.stage) return invalid('action_type and stage are required for action consent.');
  if (body.stage === 'accept' && !body.action_id) return invalid('action_id is required at the accept stage.');
  return null;
}

/** The account the row is recorded for, when the caller may reach it. */
async function resolveAccount(
  body: CreateConsentRecordBody,
  ctx: ConsentWriteContext,
): Promise<AccountRow | ConsentRefusal> {
  const { caller } = ctx;
  if (caller.kind === 'owner') {
    const accountId = body.account_id ?? caller.account_id;
    if (accountId !== caller.account_id) return ACCOUNT_NOT_FOUND;
    return (await findAccountById(accountId)) ?? ACCOUNT_NOT_FOUND;
  }
  if (!body.account_id) return refuse(400, 'VALIDATION_FAILED', 'account_id is required for an org caller.');
  const account = await findAccountById(body.account_id);
  if (!account) return ACCOUNT_NOT_FOUND;
  const visible = await accountAccess(caller, ctx.log).canSee(account);
  if (visible === 'unavailable') return UNAVAILABLE;
  return visible ? account : ACCOUNT_NOT_FOUND;
}

/** The profile the row is about, when it belongs to the account and the caller reaches it. */
async function resolveItem(
  itemId: string,
  account: AccountRow,
  network: string,
  ctx: ConsentWriteContext,
): Promise<ItemReadRow | ConsentRefusal> {
  const item = await readItemById(itemId);
  if (!item || item.created_by !== account.id || item.item_network !== network) return ITEM_NOT_FOUND;
  const custody = await assertCustody(ctx.caller, item, ctx.log);
  if (custody === 'unavailable') return UNAVAILABLE;
  return custody === 'ok' ? item : ITEM_NOT_FOUND;
}

/** Who gives a profile or action consent: the guardian for a minor's profile, after the checks. */
async function resolveGivenBy(
  item: ItemReadRow,
  account: AccountRow,
  ctx: ConsentWriteContext,
): Promise<'self' | 'guardian' | ConsentRefusal> {
  if (!isMinorProfile(item)) return 'self';
  const { caller } = ctx;
  if (caller.kind === 'org') {
    return refuse(422, 'U18_NOT_ALLOWED', "A minor's profile is consented to by their guardian, not here.");
  }
  if (caller.subject_identity_id !== undefined && !ctx.guardianApproved) {
    return refuse(422, 'GUARDIAN_SIGN_OFF_REQUIRED', "The guardian's code is needed for this consent.");
  }
  if (!isEligibleGuardian(await readGuardianFacts(account))) {
    return refuse(422, 'GUARDIAN_NOT_ELIGIBLE', "A minor's profile needs a parent or guardian aged over 18 to confirm it.");
  }
  return 'guardian';
}

async function actionRefusal(body: CreateConsentRecordBody, itemId: string): Promise<ConsentRefusal | null> {
  if (!body.action_id) return null;
  const [action] = await db
    .select({
      action_type: item_actions.action_type,
      source_item_id: item_actions.source_item_id,
      target_item_id: item_actions.target_item_id,
    })
    .from(item_actions)
    .where(eq(item_actions.action_id, body.action_id))
    .limit(1);
  const side = body.stage === 'accept' ? action?.target_item_id : action?.source_item_id;
  if (!action || side !== itemId || action.action_type !== body.action_type) return ACTION_NOT_FOUND;
  return null;
}

/**
 * The age gates `/accounts` applies to account consent: a minor's account
 * cannot give it here (#1095: the guardian owns a minor's profile), and an org
 * recording consent for an account of unknown age on a network with a
 * guardian-gated domain needs the age first. A withdrawal is never gated.
 */
async function accountAgeRefusal(
  account: AccountRow,
  network: string,
  ctx: ConsentWriteContext,
): Promise<ConsentRefusal | null> {
  if (account.age !== null && isMinor(account.age)) {
    return refuse(422, 'U18_NOT_ALLOWED', "A minor's account consent is not recorded here.");
  }
  if (ctx.caller.kind !== 'org' || account.age !== null) return null;
  let config: NetworkConfigDocument | null = null;
  try {
    config = await getNetworkConfigById(network);
  } catch (err) {
    ctx.log.warn({ err, network }, 'network config load failed during the consent age gate');
  }
  const gated = config?.domains.some((d) => guardianConsentRequired(config, d.id)) ?? false;
  return gated ? refuse(422, 'AGE_REQUIRED', 'The account needs an age before an organisation records its consent on this network.') : null;
}

interface Target {
  account: AccountRow;
  item: ItemReadRow | null;
  givenBy: 'self' | 'guardian';
  variant: ConsentVariant;
}

async function resolveTarget(body: CreateConsentRecordBody, ctx: ConsentWriteContext): Promise<Target | ConsentRefusal> {
  const account = await resolveAccount(body, ctx);
  if ('ok' in account) return account;
  if (!body.item_id) {
    if (ctx.caller.kind === 'owner' && ctx.caller.subject_identity_id !== undefined) {
      return refuse(403, 'SUBJECT_SCOPE_FORBIDDEN', "Account consent is given by the account holder, not in a child's session.");
    }
    if (body.decision === 'withdrawn' && ctx.caller.kind === 'org') {
      return refuse(422, 'CONSENT_NOT_WITHDRAWABLE', 'Only the account holder can withdraw account consent.');
    }
    if (body.decision === 'given') {
      const gate = await accountAgeRefusal(account, body.network, ctx);
      if (gate) return gate;
      // A withdrawal is the holder's to undo, not an org's (as on POST /accounts).
      if (ctx.caller.kind === 'org' && (await accountConsentWithdrawn(account.id, body.network, ctx.exec ?? db))) {
        return refuse(CONSENT_WITHDRAWN.status, CONSENT_WITHDRAWN.error, CONSENT_WITHDRAWN.message);
      }
    }
    const variant = account.age !== null && isMinor(account.age) ? 'u18' : 'adult';
    return { account, item: null, givenBy: 'self', variant };
  }
  const item = await resolveItem(body.item_id, account, body.network, ctx);
  if ('ok' in item) return item;
  const givenBy = await resolveGivenBy(item, account, ctx);
  if (typeof givenBy !== 'string') return givenBy;
  if (body.category === 'action') {
    if (body.decision === 'withdrawn') {
      return refuse(422, 'CONSENT_NOT_WITHDRAWABLE', 'Action consent cannot be withdrawn: the contact is already shared.');
    }
    const missing = await actionRefusal(body, item.item_id);
    if (missing) return missing;
  }
  return { account, item, givenBy, variant: isMinorProfile(item) ? 'u18' : 'adult' };
}

/** The version a row is recorded at: the current one for a given row, the held one for a withdrawal. */
async function resolveVersion(body: CreateConsentRecordBody, target: Target, exec: DbOrTx = db): Promise<number | ConsentRefusal> {
  const category = LEDGER_CATEGORY[body.category];
  const check = await checkConsentVersion({
    network: body.network,
    brand: body.brand,
    category,
    actionType: body.action_type,
    stage: body.stage,
    variant: target.variant,
    ...(body.decision === 'given' ? { version: body.version } : {}),
  });
  if (!check.ok) {
    if (check.code === 'consent_version_stale') {
      return {
        ...refuse(409, 'CONSENT_VERSION_STALE', 'This document version is not the current one; show the current one.'),
        current_version: check.currentVersion,
      };
    }
    return refuse(422, check.code.toUpperCase(), 'No consent document is configured for this network, brand and category.');
  }
  if (body.decision === 'given') return check.version;
  const held = await latestConsent(exec, keyOf(body, target));
  if (held?.decision !== 'given') return refuse(404, 'CONSENT_RECORD_NOT_FOUND', 'There is no consent given to withdraw.');
  return held.documentVersion;
}

/** The ledger key this entry writes, for the latest-row checks. */
function keyOf(body: CreateConsentRecordBody, target: Target): ConsentKey {
  return {
    accountId: target.account.id,
    itemId: target.item?.item_id ?? null,
    network: body.network,
    category: LEDGER_CATEGORY[body.category],
    givenBy: target.givenBy,
    ...(body.action_type === undefined ? {} : { actionType: body.action_type }),
    ...(body.stage === undefined ? {} : { stage: body.stage }),
    ...(body.action_id === undefined ? {} : { actionId: body.action_id }),
  };
}

function sourceFor(body: CreateConsentRecordBody, givenBy: 'self' | 'guardian'): string {
  if (givenBy === 'guardian') return 'guardian';
  if (body.category === 'profile_creation') return 'profile';
  return body.category === 'action' ? 'action' : 'consent_records';
}

/** Records one consent and applies its effect on the profile, in one transaction. */
/**
 * Every check of one entry, without writing: who may record it, the target,
 * the prerequisite and the version. Also run for a child session before the
 * guardian code is sent (`scoped_precheck`), so a refusal costs no code.
 */
export async function planConsentRecord(
  body: CreateConsentRecordBody,
  ctx: ConsentWriteContext,
): Promise<{ ok: true; target: Target; version: number } | ConsentRefusal> {
  const shape = shapeRefusal(body);
  if (shape) return shape;
  const target = await resolveTarget(body, ctx);
  if ('ok' in target) return target;
  const exec = ctx.exec ?? db;
  if (body.category === 'profile_creation' && body.decision === 'given' &&
    !(await hasAcceptedTermsAndPrivacy(exec, target.account.id, body.network))) {
    return refuse(422, 'CONSENT_PREREQUISITE_MISSING', 'Platform terms and privacy must be accepted before profile consent.');
  }
  const version = await resolveVersion(body, target, exec);
  if (typeof version !== 'number') return version;
  return { ok: true, target, version };
}

export async function createConsentRecord(
  body: CreateConsentRecordBody,
  ctx: ConsentWriteContext,
): Promise<ConsentRecorded | ConsentRefusal> {
  const plan = await planConsentRecord(body, ctx);
  if (!plan.ok) return plan;
  const { target, version } = plan;
  const exec = ctx.exec ?? db;
  if (body.decision === 'given') {
    // The same consent already current answers the held row and writes none.
    const held = await latestConsent(exec, keyOf(body, target));
    if (held?.decision === 'given' && held.documentVersion === version && (held.brand ?? null) === (body.brand ?? null)) {
      return { ok: true, row: held, existing: true };
    }
  }

  const channel: ConsentChannel | null = ctx.caller.kind === 'owner' ? 'self' : (body.channel ?? null);
  const row: ConsentInsert = {
    level: target.item ? 'item' : 'user',
    consentCategory: LEDGER_CATEGORY[body.category],
    actionType: body.action_type ?? null,
    actionStage: body.stage ?? null,
    userId: target.account.id,
    itemId: target.item?.item_id ?? null,
    actionId: body.action_id ?? null,
    network: body.network,
    brand: body.brand ?? null,
    documentVersion: version,
    source: sourceFor(body, target.givenBy),
    acceptedAt: new Date(),
    decision: body.decision,
    givenBy: target.givenBy,
    variant: target.variant,
  };
  const item = target.item;
  // A savepoint inside the request's transaction: a failed entry of a batch
  // undoes only its own rows.
  return exec.transaction(async (tx): Promise<ConsentRecorded> => {
    // An unpause takes the same lock before it reads consent, so it either sees
    // this withdrawal or has committed and is paused again below.
    if (item && body.category === 'profile_creation' && body.decision === 'withdrawn') {
      await lockProfileOwner(tx, item.created_by);
    }
    const [recorded] = await recordConsent(tx, [row], {
      actor: ctx.actor,
      onBehalfOrgId: ctx.caller.kind === 'org' ? ctx.caller.org_id : null,
      channel,
      idempotencyKey: ctx.idempotencyKey,
    });
    if (!recorded) throw new Error('consent insert returned no row');
    if (!item || body.category !== 'profile_creation') return { ok: true, row: recorded };
    const key = {
      item_id: item.item_id,
      item_network: item.item_network,
      item_domain: item.item_domain,
      item_type: item.item_type,
    };
    if (body.decision === 'withdrawn') {
      // Withdrawing profile consent hides the profile at once; it can be given again.
      // The write matches a live profile only; the status read above may be stale.
      const paused = (await writePauseTransition(tx, item.item_id, 'live', 'paused', ctx.actor)) === null;
      return { ok: true, row: recorded, ...(paused ? { changed: key } : {}) };
    }
    const promotion = await promoteItemOnProfileConsent(tx, item.item_id, ctx.actor);
    return {
      ok: true,
      row: recorded,
      ...(promotion.promoted ? { changed: key } : {}),
      ...(promotion.blockedByLiveLimit ? { message: LIVE_LIMIT_MESSAGE } : {}),
    };
  });
}
