/**
 * The guardian sign-off (`POST /guardian-sign-offs`, G1): a guardian signs
 * off a minor's profile in one step, with the guardian code. Every check runs
 * before the code is sent; the rows are written in one transaction.
 *
 * @module apps/api/services/consent/guardian_sign_off
 */
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { CreateGuardianSignOffBody, GuardianStatement } from '@dpg/schemas';
import { item_actions } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import type { DbOrTx } from '@/services/db_types';
import { findAccountById, type AccountRow } from '@/services/accounts/account_store';
import { readItemById, type ItemReadRow } from '@/services/items/item_list_query';
import { isMinorProfile } from '@/services/minor_profile';
import { ADULT_DECLARATION, isEligibleGuardian, readGuardianFacts } from '@/services/guardian_eligibility';
import { guardianActionConsentRow, guardianItemDocumentRow, guardianProfileConsentRow, guardianUserConsentRow } from '@/services/guardian_consent_rows';
import { promoteItemOnProfileConsent } from '@/services/item_service';
import { checkConsentVersion, recordConsent, type ConsentInsert, type ConsentRow, type VersionCheck } from './ledger';
import type { ConsentRefusal, ItemChange } from './create_consent_record';

const refuse = (status: number, error: string, message: string): ConsentRefusal => ({ ok: false, status, error, message });
const ITEM_NOT_FOUND = refuse(404, 'ITEM_NOT_FOUND', 'No profile with this id is within reach.');
const LIVE_LIMIT_MESSAGE =
  'Live profile limit reached. The sign-off is saved and the profile stays a draft until a live profile is paused or retired.';

/** Everything the write needs, settled before the guardian code is sent. */
export interface SignOffPlan {
  ok: true;
  account: AccountRow;
  item: ItemReadRow;
  documents: { terms: number; privacy: number; guardian_declaration: number };
  /** The adult declaration version, when the guardian's age is unknown and none is on record. */
  adultDeclaration: number | null;
  statements: PlannedStatement[];
}

type CheckedStatement =
  | { category: 'profile_creation' }
  | { category: 'action'; action_type: string; stage: 'initiate' | 'accept'; action_id: string | null };
export type PlannedStatement = CheckedStatement & { version: number };

function versionRefusal(check: Exclude<VersionCheck, { ok: true }>): ConsentRefusal {
  if (check.code === 'consent_version_stale') {
    return {
      ...refuse(409, 'CONSENT_VERSION_STALE', 'This document version is not the current one; show the current one.'),
      current_version: check.currentVersion,
    };
  }
  return refuse(422, check.code.toUpperCase(), `Consent is not configured: ${check.code}.`);
}

/** The statement in its checked shape, or why it is refused. */
async function checkStatement(
  statement: GuardianStatement,
  itemId: string,
): Promise<CheckedStatement | ConsentRefusal> {
  if (statement.category === 'profile_creation') {
    return statement.action_type || statement.stage || statement.action_id
      ? refuse(400, 'VALIDATION_FAILED', 'action_type, stage and action_id are only used for action statements.')
      : { category: 'profile_creation' };
  }
  const { action_type, stage, action_id } = statement;
  if (!action_type || !stage) {
    return refuse(400, 'VALIDATION_FAILED', 'action_type and stage are required for an action statement.');
  }
  if (stage === 'accept' && !action_id) {
    return refuse(400, 'VALIDATION_FAILED', 'action_id is required for the accept stage.');
  }
  const planned = { category: 'action' as const, action_type, stage, action_id: action_id ?? null };
  if (!action_id) return planned;
  const [action] = await db
    .select({
      action_type: item_actions.action_type,
      source_item_id: item_actions.source_item_id,
      target_item_id: item_actions.target_item_id,
    })
    .from(item_actions)
    .where(eq(item_actions.action_id, action_id))
    .limit(1);
  const side = stage === 'accept' ? action?.target_item_id : action?.source_item_id;
  if (!action || side !== itemId || action.action_type !== action_type) {
    return refuse(404, 'ACTION_NOT_FOUND', 'No action with this id involves this profile.');
  }
  return planned;
}

/** A document the server records with every sign-off; its current version, never the client's. */
async function documentVersion(
  body: CreateGuardianSignOffBody,
  category: 'terms' | 'privacy' | 'guardian_declaration' | typeof ADULT_DECLARATION,
): Promise<number | ConsentRefusal> {
  const check = await checkConsentVersion({ network: body.network, brand: body.brand, category, variant: 'u18' });
  return check.ok ? check.version : versionRefusal(check);
}

/**
 * Checks a sign-off: the profile is a minor's the signed-in account owns, the
 * account may act as guardian, and every version is current. Child sessions
 * reach only their own profile.
 */
export async function planSignOff(
  body: CreateGuardianSignOffBody,
  accountId: string,
  reachable: (item: ItemReadRow) => Promise<'ok' | 'not_found' | 'unavailable'>,
): Promise<SignOffPlan | ConsentRefusal> {
  const [account, item] = await Promise.all([findAccountById(accountId), readItemById(body.item_id)]);
  if (!account || !item || item.created_by !== account.id || item.item_network !== body.network) return ITEM_NOT_FOUND;
  const reach = await reachable(item);
  if (reach === 'unavailable') return refuse(503, 'PERMISSIONS_UNAVAILABLE', 'Permissions could not be checked; try again shortly.');
  if (reach === 'not_found') return ITEM_NOT_FOUND;
  if (!isMinorProfile(item)) {
    return refuse(422, 'NOT_A_MINOR_PROFILE', 'A guardian sign-off is for a minor\'s profile; record consent with /consent-records.');
  }

  const facts = await readGuardianFacts(account);
  let adultDeclaration: number | null = null;
  if (!isEligibleGuardian(facts)) {
    // A known minor age always refuses; an unknown age is settled by the adult
    // declaration the guardian makes in this same step.
    if (account.age !== null) {
      return refuse(422, 'GUARDIAN_NOT_ELIGIBLE', "A minor's profile needs a parent or guardian aged over 18 to confirm it.");
    }
    const declared = await documentVersion(body, ADULT_DECLARATION);
    if (typeof declared !== 'number') return declared;
    adultDeclaration = declared;
  }

  const documents = { terms: 0, privacy: 0, guardian_declaration: 0 };
  for (const category of ['terms', 'privacy', 'guardian_declaration'] as const) {
    const version = await documentVersion(body, category); // NOSONAR typescript:S9382 — a few config reads
    if (typeof version !== 'number') return version;
    documents[category] = version;
  }

  const statements: SignOffPlan['statements'] = [];
  for (const statement of body.statements) {
    const checked = await checkStatement(statement, item.item_id); // NOSONAR typescript:S9382 — first refusal wins
    if ('ok' in checked) return checked;
    const check = await checkConsentVersion({
      network: body.network,
      brand: body.brand,
      category: statement.category,
      actionType: statement.action_type,
      stage: statement.stage,
      variant: 'u18',
      version: statement.version,
    });
    if (!check.ok) return versionRefusal(check);
    statements.push({ ...checked, version: check.version });
  }
  return { ok: true, account, item, documents, adultDeclaration, statements };
}

export interface SignedOff {
  ok: true;
  rows: ConsentRow[];
  message?: string;
  changed?: ItemChange;
}

/** Writes a checked sign-off: every row `given_by: guardian`, actor = the guardian account. */
export async function writeSignOff(
  body: CreateGuardianSignOffBody,
  plan: SignOffPlan,
  ctx: {
    idempotencyKey: string | null;
    log: FastifyBaseLogger;
    /** Runs in the write's transaction, after the rows: stores the idempotent answer with them. */
    inTransaction?: (tx: DbOrTx, signed: SignedOff) => Promise<void>;
  },
): Promise<SignedOff> {
  const { account, item } = plan;
  const actor = `account:${account.id}`;
  const base = { userId: account.id, itemId: item.item_id, network: body.network, brand: body.brand ?? null };
  const acceptedAt = new Date();
  const rows: ConsentInsert[] = [];
  if (plan.adultDeclaration !== null) {
    rows.push({
      ...guardianUserConsentRow({
        category: ADULT_DECLARATION,
        userId: account.id,
        network: body.network,
        documentVersion: plan.adultDeclaration,
        source: 'guardian',
      }),
      brand: body.brand ?? null,
    });
  }
  for (const category of ['guardian_declaration', 'terms', 'privacy'] as const) {
    rows.push(guardianItemDocumentRow({ ...base, category, documentVersion: plan.documents[category], acceptedAt }));
  }
  for (const s of plan.statements) {
    rows.push(
      s.category === 'profile_creation'
        ? guardianProfileConsentRow({ ...base, documentVersion: s.version, acceptedAt })
        : guardianActionConsentRow({
            ...base,
            actionType: s.action_type,
            actionStage: s.stage,
            actionId: s.action_id,
            documentVersion: s.version,
            acceptedAt,
          }),
    );
  }

  return db.transaction(async (tx): Promise<SignedOff> => {
    const signed = await writeRows(tx);
    await ctx.inTransaction?.(tx, signed);
    return signed;
  });

  async function writeRows(tx: DbOrTx): Promise<SignedOff> {
    const written = await recordConsent(tx, rows, {
      actor,
      channel: 'self',
      idempotencyKey: ctx.idempotencyKey,
    });
    if (!plan.statements.some((s) => s.category === 'profile_creation')) return { ok: true, rows: written };
    const promotion = await promoteItemOnProfileConsent(tx, item.item_id, actor);
    const changed: ItemChange = {
      item_id: item.item_id,
      item_network: item.item_network,
      item_domain: item.item_domain,
      item_type: item.item_type,
    };
    return {
      ok: true,
      rows: written,
      ...(promotion.promoted ? { changed } : {}),
      ...(promotion.blockedByLiveLimit ? { message: LIVE_LIMIT_MESSAGE } : {}),
    };
  }
}
