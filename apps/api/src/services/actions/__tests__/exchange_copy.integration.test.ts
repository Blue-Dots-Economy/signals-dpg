/**
 * The acting user's copy row (R2.1 S3, R21-2, R21-11) against Postgres: stored
 * in a partition named by the holding exchange's id, `requested`, pair cap on
 * A, `failed` frees the pair, and the copy lookup only matches a live,
 * unexpired copy of another exchange.
 *
 * Runs with `pnpm --filter api test:integration` against a migrated database;
 * skips when POSTGRES_URL / POSTGRES_USER is unset.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';

const { LOCAL, PEER, suffix } = vi.hoisted(() => {
  const id = Math.random().toString(36).slice(2, 10);
  return { suffix: id, LOCAL: `cplocal${id}`, PEER: `exchange-b-${id}.local` };
});

vi.mock('@/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config')>()),
  signalsSearchConfig: { exchange_network_id: LOCAL, exchange_actions_enabled: true },
}));
vi.mock('@/network_configs', () => ({
  getNetworkConfigs: vi.fn(async () => [{ id: LOCAL }]),
}));
vi.mock('@/services/consent_version', () => ({ resolveConsentVersion: vi.fn(async () => 1) }));
vi.mock('@/services/minor_guardian_repo', () => ({ getWardAge: vi.fn(async () => 30) }));
vi.mock('@dpg/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dpg/auth')>()),
  getPiiKey: () => Buffer.alloc(32, 3),
}));

import { db } from '@api/db/postgres/drizzle_config';
import { ensureItemPartition } from '@dpg/database';
import { applyExchangeAnswer, createCopyAction, findExchangeCopyTarget, isExchangeCopyRow } from '../exchange_copy';
import { userRef } from '@/utils/user_ref';
import type { NetworkConfig } from '@dpg/config';

const can_run = Boolean(process.env.POSTGRES_URL ?? process.env.POSTGRES_USER);
const describeIf = can_run ? describe : describe.skip;

const OWNER = `cp-user-${suffix}`;
const DOMAIN = 'provider';
const TYPE = 'job_posting_1.0';
const exchangeConfig = { id: LOCAL, actions: {} } as unknown as NetworkConfig;

async function insertCopy(opts: { expired?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`
    INSERT INTO items (item_network, item_domain, item_type, item_id, item_instance_url, item_schema_url,
      created_by, lifecycle_status, expires_at)
    VALUES (${PEER}, ${DOMAIN}, ${TYPE}, ${id}, 'http://b.example', 'http://a.example/schema', 'system', 'live',
      ${opts.expired ? sql`now() - interval '1 hour'` : sql`now() + interval '1 day'`})`);
  return id;
}

function input(targetId: string, sourceId: string) {
  return {
    actionType: 'apply',
    source: {
      item_network: LOCAL,
      item_domain: 'seeker',
      item_type: 'profile_1.0',
      item_id: sourceId,
      item_instance_url: 'http://a.example',
    },
    target: {
      item_network: PEER,
      item_domain: DOMAIN,
      item_type: TYPE,
      item_id: targetId,
      item_instance_url: 'http://b.example',
    },
    copy: { exchangeNetwork: LOCAL, peer: PEER, createdBy: 'system', instanceUrl: 'http://b.example' },
    exchangeConfig,
    ownerUserId: OWNER,
    requirementsSnapshot: { note: 'hi' },
    performedByOrgId: null,
    performedByServiceUserId: null,
    consent: { acknowledged: true as const, version: 1, brand: null },
    consentVersion: 1,
    gate: { channel: 'self' as const, age: 'adult' as const, guardian: 'not_required' as const },
  };
}

describeIf('exchange copy row', () => {
  beforeAll(async () => {
    await db.execute(sql`
      INSERT INTO "user" (id, name, email_verified, created_at, updated_at)
      VALUES (${OWNER}, 'Copy test', false, now(), now()) ON CONFLICT (id) DO NOTHING`);
    await ensureItemPartition(db, PEER, DOMAIN);
  });

  afterAll(async () => {
    const p = PEER.toLowerCase().replace(/[^a-z0-9]+/g, '');
    await db.execute(sql`DELETE FROM consent_record WHERE user_id = ${OWNER}`);
    await db.execute(sql.raw(`DROP TABLE IF EXISTS a_p_${p}, i_p_${p} CASCADE`));
    await db.execute(sql`DELETE FROM "user" WHERE id = ${OWNER}`);
  });

  it('finds a live copy of another exchange, and not an expired one or a configured network', async () => {
    const live = await insertCopy();
    const expired = await insertCopy({ expired: true });
    const key = { item_network: PEER, item_domain: DOMAIN, item_type: TYPE };
    expect(await findExchangeCopyTarget({ ...key, item_id: live })).toMatchObject({
      exchangeNetwork: LOCAL,
      peer: PEER,
      createdBy: 'system',
      instanceUrl: 'http://b.example',
    });
    expect(await findExchangeCopyTarget({ ...key, item_id: expired })).toBeNull();
    expect(await findExchangeCopyTarget({ ...key, item_network: LOCAL, item_id: live })).toBeNull();
  });

  it('stores a requested copy row under the holding exchange\'s id and returns the prepared request', async () => {
    const target = await insertCopy();
    const source = randomUUID();
    const result = await createCopyAction(input(target, source));

    expect(result).toMatchObject({ action_status: 'requested', update_count: 0 });
    expect(result.exchange.peer).toBe(PEER);
    expect(result.exchange.request).toMatchObject({
      source_item_owner: userRef(OWNER),
      exchange_gate: { channel: 'self', age: 'adult', guardian: 'not_required' },
      requirements_snapshot: { note: 'hi' },
    });
    expect(JSON.stringify(result.exchange.request)).not.toContain(OWNER);

    const rows = await db.execute(sql`
      SELECT partition_network, source_item_owner, target_item_owner FROM item_actions
      WHERE partition_network = ${PEER} AND action_type = 'apply' AND action_id = ${result.action_id}`);
    expect(rows.rows[0]).toEqual({ partition_network: PEER, source_item_owner: OWNER, target_item_owner: 'system' });

    const consent = await db.execute(sql`
      SELECT action_stage, metadata FROM consent_record WHERE action_id = ${result.action_id}`);
    expect(consent.rows).toEqual([{ action_stage: 'exchange_initiate', metadata: { exchange: PEER } }]);
  });

  it('applies the pair cap on A, and a failed copy row frees the pair', async () => {
    const target = await insertCopy();
    const source = randomUUID();
    const first = await createCopyAction(input(target, source));
    await expect(createCopyAction(input(target, source))).rejects.toMatchObject({ errorCode: 'ACTION_LIMIT_REACHED' });

    await db.execute(sql`
      UPDATE item_actions SET action_status = 'failed'
      WHERE partition_network = ${PEER} AND action_type = 'apply' AND action_id = ${first.action_id}`);
    await expect(createCopyAction(input(target, source))).resolves.toMatchObject({ action_status: 'requested' });
  });

  it('keeps the copy row when the copy expires and is deleted', async () => {
    const target = await insertCopy();
    const result = await createCopyAction(input(target, randomUUID()));
    await db.execute(sql`DELETE FROM items WHERE item_network = ${PEER} AND item_id = ${target}`);
    const rows = await db.execute(sql`
      SELECT 1 FROM item_actions WHERE partition_network = ${PEER} AND action_id = ${result.action_id}`);
    expect(rows.rows).toHaveLength(1);
  });

  it('tells copy rows from local rows by their partition', async () => {
    expect(await isExchangeCopyRow({ partition_network: PEER })).toBe(true);
    expect(await isExchangeCopyRow({ partition_network: LOCAL })).toBe(false);
  });

  it('applies the holding exchange\'s answer once, ignores an older one, and stores a refusal as failed', async () => {
    const readRow = async (id: string) => {
      const rows = await db.execute(sql`
        SELECT partition_network, action_type, action_id, action_status, update_count, remarks
        FROM item_actions WHERE partition_network = ${PEER} AND action_id = ${id}`);
      return rows.rows[0] as {
        partition_network: string; action_type: string; action_id: string;
        action_status: string; update_count: number; remarks: string | null;
      };
    };

    const created = await createCopyAction(input(await insertCopy(), randomUUID()));
    await applyExchangeAnswer(await readRow(created.action_id), { actionStatus: 'created', updateCount: 0 });
    expect(await readRow(created.action_id)).toMatchObject({ action_status: 'created', update_count: 0 });

    await applyExchangeAnswer(await readRow(created.action_id), { actionStatus: 'accepted', updateCount: 2 });
    const older = await applyExchangeAnswer(await readRow(created.action_id), { actionStatus: 'viewed', updateCount: 1 });
    expect(older).toMatchObject({ action_status: 'accepted', update_count: 2 });
    expect(await readRow(created.action_id)).toMatchObject({ action_status: 'accepted', update_count: 2 });

    const refused = await createCopyAction(input(await insertCopy(), randomUUID()));
    await applyExchangeAnswer(await readRow(refused.action_id), {
      actionStatus: 'failed',
      updateCount: 0,
      errorCode: 'ITEM_NOT_AVAILABLE',
      remarks: 'target_item is not live',
    });
    expect(await readRow(refused.action_id)).toMatchObject({
      action_status: 'failed',
      remarks: 'ITEM_NOT_AVAILABLE: target_item is not live',
    });
  });
});
