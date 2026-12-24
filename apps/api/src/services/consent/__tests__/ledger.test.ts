import { beforeEach, describe, expect, it, vi } from 'vitest';

const getConfiguredNetworkSchemas = vi.fn();
vi.mock('@/network_schema_cache', () => ({
  getConfiguredNetworkSchemas: () => getConfiguredNetworkSchemas(),
}));

import {
  actorColumns,
  checkConsentVersion,
  isConsentHeld,
  latestConsent,
  normaliseConsentRow,
  recordConsent,
  type ConsentInsert,
} from '@/services/consent/ledger';
import type { DbOrTx } from '@/services/db_types';

const base: ConsentInsert = {
  level: 'user',
  consentCategory: 'terms',
  userId: '00000000-0000-4000-8000-000000000001',
  network: 'blue_dot',
  documentVersion: 3,
  source: 'signup',
  acceptedAt: new Date('2026-12-22T10:00:00Z'),
};

beforeEach(() => {
  getConfiguredNetworkSchemas.mockResolvedValue([
    {
      kind: 'consent_config',
      network: 'blue_dot',
      schema: {
        documents: { terms: { current_version: 3 } },
        u18_documents: { terms: { current_version: 5 } },
        actions: { connect: { initiate: { current_version: 2 } } },
      },
    },
    { kind: 'consent_config', network: 'blue_dot', brand: 'alimco', schema: { documents: { terms: { current_version: 4 } } } },
  ]);
});

describe('actorColumns', () => {
  it('splits an account actor', () => {
    expect(actorColumns('account:abc')).toEqual({ actorAccountId: 'abc', actorClientId: null });
  });
  it('splits a service actor', () => {
    expect(actorColumns('service:aggregator-dpg')).toEqual({ actorAccountId: null, actorClientId: 'aggregator-dpg' });
  });
  it('leaves both null for anything else', () => {
    expect(actorColumns(undefined)).toEqual({ actorAccountId: null, actorClientId: null });
    expect(actorColumns('system')).toEqual({ actorAccountId: null, actorClientId: null });
  });
});

describe('normaliseConsentRow', () => {
  it('defaults decision, given_by and the context columns', () => {
    expect(
      normaliseConsentRow(base, { actor: 'account:a1', channel: 'self', onBehalfOrgId: 'org1', idempotencyKey: 'k1' }),
    ).toMatchObject({
      decision: 'given',
      givenBy: 'self',
      variant: null,
      actorAccountId: 'a1',
      actorClientId: null,
      onBehalfOrgId: 'org1',
      channel: 'self',
      idempotencyKey: 'k1',
    });
  });

  it('reads given_by from a guardian source and the variant from metadata', () => {
    const row = normaliseConsentRow({ ...base, source: 'guardian', metadata: { variant: 'u18' } });
    expect(row).toMatchObject({ givenBy: 'guardian', variant: 'u18', channel: null, onBehalfOrgId: null });
  });

  it('ignores an unknown metadata variant and keeps values set on the row', () => {
    const row = normaliseConsentRow(
      { ...base, metadata: { variant: 'x' }, decision: 'withdrawn', givenBy: 'guardian', actorClientId: 'svc' },
      { actor: 'account:a1' },
    );
    expect(row).toMatchObject({ variant: null, decision: 'withdrawn', givenBy: 'guardian', actorClientId: 'svc', actorAccountId: 'a1' });
  });
});

function fakeExec(result: unknown[]) {
  const calls: { values?: unknown; where?: unknown } = {};
  const chain = {
    values: (v: unknown) => {
      calls.values = v;
      return chain;
    },
    returning: () => Promise.resolve(result),
    from: () => chain,
    where: (w: unknown) => {
      calls.where = w;
      return chain;
    },
    orderBy: () => chain,
    limit: () => Promise.resolve(result),
  };
  const exec = { insert: () => chain, select: () => chain } as unknown as DbOrTx;
  return { exec, calls };
}

describe('recordConsent', () => {
  it('writes nothing for no rows', async () => {
    const { exec, calls } = fakeExec([]);
    expect(await recordConsent(exec, [])).toEqual([]);
    expect(calls.values).toBeUndefined();
  });

  it('inserts normalised rows and returns them', async () => {
    const { exec, calls } = fakeExec([{ id: 'r1' }]);
    expect(await recordConsent(exec, [base], { actor: 'service:svc' })).toEqual([{ id: 'r1' }]);
    expect(calls.values).toEqual([expect.objectContaining({ actorClientId: 'svc', givenBy: 'self' })]);
  });
});

describe('latestConsent / isConsentHeld', () => {
  it('returns the newest row, or null', async () => {
    expect(await latestConsent(fakeExec([{ id: 'r2' }]).exec, { category: 'terms', accountId: 'a', itemId: null })).toEqual({ id: 'r2' });
    expect(
      await latestConsent(fakeExec([]).exec, {
        category: 'action',
        itemId: 'i',
        actionId: 'x',
        network: 'n',
        actionType: 'connect',
        stage: 'initiate',
        givenBy: 'guardian',
      }),
    ).toBeNull();
  });

  it('holds only when the newest row is given', async () => {
    expect(await isConsentHeld(fakeExec([{ decision: 'given' }]).exec, { category: 'terms' })).toBe(true);
    expect(await isConsentHeld(fakeExec([{ decision: 'withdrawn' }]).exec, { category: 'terms' })).toBe(false);
    expect(await isConsentHeld(fakeExec([]).exec, { category: 'terms' })).toBe(false);
  });
});

describe('checkConsentVersion', () => {
  it('accepts the current version, and stamps it when none is given', async () => {
    expect(await checkConsentVersion({ network: 'blue_dot', category: 'terms', variant: 'adult', version: 3 })).toEqual({ ok: true, version: 3 });
    expect(await checkConsentVersion({ network: 'blue_dot', category: 'terms', variant: 'u18' })).toEqual({ ok: true, version: 5 });
  });

  it('uses the brand entry over the network default', async () => {
    expect(await checkConsentVersion({ network: 'blue_dot', brand: 'alimco', category: 'terms', variant: 'adult' })).toEqual({ ok: true, version: 4 });
  });

  it('refuses a stale version with the current one', async () => {
    expect(await checkConsentVersion({ network: 'blue_dot', category: 'terms', variant: 'adult', version: 2 })).toEqual({
      ok: false,
      code: 'consent_version_stale',
      currentVersion: 3,
    });
  });

  it('refuses an unknown network, an unknown brand and an unconfigured tuple', async () => {
    expect(await checkConsentVersion({ network: 'nope', category: 'terms', variant: 'adult' })).toEqual({ ok: false, code: 'unknown_network' });
    expect(await checkConsentVersion({ network: 'blue_dot', brand: 'x', category: 'terms', variant: 'adult' })).toEqual({ ok: false, code: 'unknown_brand' });
    expect(await checkConsentVersion({ network: 'blue_dot', category: 'privacy', variant: 'adult' })).toEqual({ ok: false, code: 'consent_not_configured' });
  });

  it('resolves action statements by type and stage', async () => {
    expect(
      await checkConsentVersion({ network: 'blue_dot', category: 'action', actionType: 'connect', stage: 'initiate', variant: 'adult', version: 2 }),
    ).toEqual({ ok: true, version: 2 });
  });
});
