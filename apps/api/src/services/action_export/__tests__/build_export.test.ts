import { describe, it, expect, vi } from 'vitest';
import { parseNetworkConfigDocument } from '@dpg/schemas';
import {
  buildExport,
  FIXED_COLUMNS,
  type BuildExportInput,
  type ExportActionRow,
  type ExportItem,
} from '../build_export';

// #770: pure core of POST /action/export — eligibility, counterparty, reveal
// gate, skips, one-type-per-file, columns. No DB, no crypto.

const HERE = 'http://here.local';
const NET = 'blue_dot';
const T = 'profile_1';
const ME = 'user-me';
const OTHER = 'user-other';

const statusEvent = {
  type: 'object',
  properties: { status: { type: 'string', enum: ['created', 'accepted', 'rejected'] } },
};
const inter = (from: string, to: string, requester: string[]) => ({
  from_domain: from,
  to_domain: to,
  requirement_schema: { type: 'object' },
  event_schema: statusEvent,
  reveals_pii_on_status: ['accepted'],
  export: { requester_domains: requester },
});
const rules = [{ status: 'new', when: 'default' }];

const DOMAINS = [
  {
    id: 'seeker',
    status_rules: rules,
    item_schemas: {
      [T]: {
        type: 'object',
        properties: {
          beneficiary_name: { type: 'string', private: true },
          mobile_number: { type: 'string', private: true },
          gender: { type: 'string' },
          looking_for: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
  {
    id: 'provider',
    status_rules: rules,
    item_schemas: {
      [T]: {
        type: 'object',
        properties: {
          contact_name: { type: 'string', private: true },
          organisation_name: { type: 'string' },
        },
      },
    },
  },
  {
    id: 'service_provider',
    status_rules: rules,
    item_schemas: {
      [T]: { type: 'object', properties: { org: { type: 'string' } } },
    },
  },
];

const CFG = parseNetworkConfigDocument({
  id: NET,
  domains: DOMAINS,
  actions: {
    connect: {
      interactions: [
        inter('seeker', 'provider', ['provider']),
        inter('provider', 'seeker', ['provider']),
        inter('seeker', 'service_provider', ['service_provider']),
        inter('service_provider', 'seeker', ['service_provider']),
        inter('provider', 'service_provider', ['provider', 'service_provider']),
        inter('service_provider', 'provider', ['provider', 'service_provider']),
      ],
    },
  },
});

type Side = { id: string; domain: string; owner: string; instance?: string };
let n = 0;
const row = (
  source: Side,
  target: Side,
  status = 'accepted',
  extra: Partial<ExportActionRow> = {}
): ExportActionRow => ({
  action_id: `a${++n}`,
  action_type: 'connect',
  action_status: status,
  created_at: new Date('2026-09-01T00:00:00Z'),
  updated_at: new Date('2026-09-02T00:00:00Z'),
  match_score: 0.81,
  source_item_id: source.id,
  source_item_network: NET,
  source_item_domain: source.domain,
  source_item_type: T,
  source_item_owner: source.owner,
  source_item_instance_url: source.instance ?? HERE,
  target_item_id: target.id,
  target_item_network: NET,
  target_item_domain: target.domain,
  target_item_type: T,
  target_item_owner: target.owner,
  target_item_instance_url: target.instance ?? HERE,
  ...extra,
});

const item = (
  id: string,
  domain: string,
  state: Record<string, unknown>,
  lifecycle = 'live'
): ExportItem => ({
  item_id: id,
  item_network: NET,
  item_domain: domain,
  item_type: T,
  item_state: state,
  item_private_state: `enc:${id}`,
  lifecycle_status: lifecycle,
});

const myProvider = { id: 'p-me', domain: 'provider', owner: ME };
const mySP = { id: 'sp-me', domain: 'service_provider', owner: ME };
const seekerA = { id: 's-a', domain: 'seeker', owner: OTHER };
const seekerB = { id: 's-b', domain: 'seeker', owner: OTHER };
const otherProvider = { id: 'p-x', domain: 'provider', owner: OTHER };

const REAL: Record<string, Record<string, unknown>> = {
  's-a': { beneficiary_name: 'Meera Kumari', mobile_number: '9876543210', gender: 'Female', looking_for: ['Education'] },
  's-b': { beneficiary_name: 'Ravi Das', mobile_number: '9876543211', gender: 'Male', looking_for: ['Pension'] },
};

const baseItems = () =>
  new Map<string, ExportItem>([
    ['p-me', item('p-me', 'provider', { organisation_name: 'Mine' })],
    ['sp-me', item('sp-me', 'service_provider', { org: 'Mine SP' })],
    ['s-a', item('s-a', 'seeker', { beneficiary_name: 'M***', mobile_number: '98******10', gender: 'Female', looking_for: ['Education'] })],
    ['s-b', item('s-b', 'seeker', { beneficiary_name: 'R***', mobile_number: '98******11', gender: 'Male', looking_for: ['Pension'] })],
    ['p-x', item('p-x', 'provider', { contact_name: 'A***', organisation_name: 'Other Org' })],
  ]);

const input = (over: Partial<BuildExportInput>): BuildExportInput => ({
  userId: ME,
  currentInstanceUrl: HERE,
  rows: [],
  items: baseItems(),
  getNetworkConfig: (id) => (id === NET ? CFG : null),
  filters: {},
  projection: { fields: '*' },
  include: [],
  decrypt: (it) => REAL[it.item_id] ?? it.item_state,
  ...over,
});

const okOf = (r: ReturnType<typeof buildExport>) => {
  if (!r.ok) throw new Error(`expected ok, got ${r.status} ${r.error}`);
  return r;
};
const col = (r: ReturnType<typeof okOf>, name: string) => r.header.indexOf(name);

describe('buildExport — counterparty and columns', () => {
  it('exports the counterparty for both received and initiated rows', () => {
    const received = row(seekerA, myProvider); // seeker → me
    const initiated = row(myProvider, seekerB); // me → seeker
    const r = okOf(buildExport(input({ rows: [received, initiated] })));

    expect(r.counterparty).toEqual({ network: NET, domain: 'seeker', item_type: T });
    expect(r.header).toEqual([
      ...FIXED_COLUMNS,
      'beneficiary_name',
      'mobile_number',
      'gender',
      'looking_for',
    ]);
    // One plain-word heading per column, never a snake_case key.
    expect(r.labels).toHaveLength(r.header.length);
    expect(r.labels.slice(0, 3)).toEqual(['Action ID', 'Action', 'Status']);
    expect(r.labels.every((l) => !/_|[a-z][A-Z]/.test(l))).toBe(true);
    expect(r.records.map((rec) => rec[col(r, 'counterparty_item_id')])).toEqual(['s-a', 's-b']);
    expect(r.records.map((rec) => rec[col(r, 'direction')])).toEqual(['received', 'initiated']);
  });

  it('treats a profile the requester is named on as their own side', () => {
    const named = { id: 'p-named', domain: 'provider', owner: 'user-owner' };
    const items = baseItems();
    items.set('p-named', item('p-named', 'provider', { organisation_name: 'Named' }));
    const received = row(seekerA, named);
    const initiated = row(named, seekerB);
    const r = okOf(buildExport(input({ rows: [received, initiated], items, namedItemIds: new Set(['p-named']) })));
    expect(r.records.map((rec) => rec[col(r, 'counterparty_item_id')])).toEqual(['s-a', 's-b']);
    expect(r.records.map((rec) => rec[col(r, 'direction')])).toEqual(['received', 'initiated']);
    expect(r.records.flat()).not.toContain('p-named');
  });

  it('never exports the requester’s own item', () => {
    const r = okOf(buildExport(input({ rows: [row(seekerA, myProvider)] })));
    expect(r.records.flat()).not.toContain('p-me');
  });

  it('adds match_score after the fixed columns when included', () => {
    const r = okOf(
      buildExport(input({ rows: [row(seekerA, myProvider)], include: ['match_score'] }))
    );
    expect(r.header[FIXED_COLUMNS.length]).toBe('match_score');
    expect(r.labels[FIXED_COLUMNS.length]).toBe('Match score');
    expect(r.records[0][FIXED_COLUMNS.length]).toBe(0.81);
  });

  it('honours a field list projection', () => {
    const r = okOf(
      buildExport(
        input({ rows: [row(seekerA, myProvider)], projection: { fields: ['gender', 'beneficiary_name'] } })
      )
    );
    expect(r.header.slice(FIXED_COLUMNS.length)).toEqual(['beneficiary_name', 'gender']);
  });

  it('rejects an unknown projection field with 400 UNKNOWN_FIELD', () => {
    const r = buildExport(
      input({ rows: [row(seekerA, myProvider)], projection: { fields: ['phone'] } })
    );
    expect(r).toMatchObject({ ok: false, status: 400, error: 'UNKNOWN_FIELD', details: { fields: ['phone'] } });
  });

  it('empty row set → fixed columns only, no counterparty', () => {
    const r = okOf(buildExport(input({ rows: [] })));
    expect(r.header).toEqual([...FIXED_COLUMNS]);
    expect(r.labels).toHaveLength(FIXED_COLUMNS.length);
    expect(r.records).toEqual([]);
    expect(r.counterparty).toBeUndefined();
  });
});

describe('buildExport — reveal gate', () => {
  it('accepted + both live → decrypted and counted as revealed', () => {
    const r = okOf(buildExport(input({ rows: [row(seekerA, myProvider)] })));
    const rec = r.records[0];
    expect(rec[col(r, 'beneficiary_name')]).toBe('Meera Kumari');
    expect(rec[col(r, 'mobile_number')]).toBe('9876543210');
    expect(r.counts).toMatchObject({ row_count: 1, revealed_count: 1, masked_count: 0 });
  });

  it('a status outside reveals_pii_on_status is never exported (skipped, counted)', () => {
    const r = okOf(
      buildExport(input({ rows: [row(seekerA, myProvider), row(seekerB, myProvider, 'created')] }))
    );
    expect(r.records.map((rec) => rec[col(r, 'counterparty_item_id')])).toEqual(['s-a']);
    expect(r.counts.skipped_not_enabled).toBe(1);
  });

  it('only non-exportable statuses → 403, nothing exported', () => {
    const r = buildExport(input({ rows: [row(seekerA, myProvider, 'created')] }));
    expect(r).toMatchObject({ ok: false, status: 403, error: 'EXPORT_NOT_ENABLED' });
  });

  it('lists every revealed row for the per-subject reveal audit', () => {
    const items = baseItems();
    items.set('s-b', { ...items.get('s-b')!, lifecycle_status: 'paused' });
    const a = row(seekerA, myProvider);
    const b = row(seekerB, myProvider);
    const r = okOf(buildExport(input({ rows: [a, b], items })));
    // s-b is paused → masked → not a reveal.
    expect(r.reveals).toEqual([
      {
        action_id: a.action_id,
        action_type: 'connect',
        action_status: 'accepted',
        item_id: 's-a',
        item_owner: OTHER,
      },
    ]);
  });

  it('the file has no reveal-flag column — masked values speak for themselves', () => {
    const r = okOf(buildExport(input({ rows: [row(seekerA, myProvider)] })));
    expect(r.header).not.toContain('pii_revealed');
  });

  it('counterparty paused → masked', () => {
    const items = baseItems();
    items.set('s-a', { ...items.get('s-a')!, lifecycle_status: 'paused' });
    const r = okOf(buildExport(input({ rows: [row(seekerA, myProvider)], items })));
    expect(r.records[0][col(r, 'beneficiary_name')]).toBe('M***');
  });

  it('requester’s own profile paused → masked', () => {
    const items = baseItems();
    items.set('p-me', { ...items.get('p-me')!, lifecycle_status: 'paused' });
    const r = okOf(buildExport(input({ rows: [row(seekerA, myProvider)], items })));
    expect(r.records[0][col(r, 'beneficiary_name')]).toBe('M***');
    expect(r.counts).toMatchObject({ revealed_count: 0, masked_count: 1 });
  });

  it('decrypt failure → masked row and the error is reported', () => {
    const onDecryptError = vi.fn();
    const r = okOf(
      buildExport(
        input({
          rows: [row(seekerA, myProvider)],
          decrypt: () => {
            throw new Error('bad blob');
          },
          onDecryptError,
        })
      )
    );
    expect(r.records[0][col(r, 'beneficiary_name')]).toBe('M***');
    expect(r.counts).toMatchObject({ revealed_count: 0, masked_count: 1 });
    expect(onDecryptError).toHaveBeenCalledWith(expect.any(Error), 's-a');
  });
});

describe('buildExport — reveal statuses differ across the requester’s networks', () => {
  // bluedots-schemas#45 widens blue_dot to reveal on `completed`; a network
  // still on `accepted` alone must not inherit that. The route admits the
  // UNION of the requester's networks' exportable statuses, so the per-row,
  // per-interaction rules here are what keep the stricter network's row out.
  const STRICT = 'purple_dot';
  const withStatuses = (id: string, reveals: string[]) =>
    parseNetworkConfigDocument({
      id,
      domains: DOMAINS,
      actions: {
        connect: {
          interactions: [
            {
              ...inter('seeker', 'provider', ['provider']),
              event_schema: {
                type: 'object',
                properties: {
                  status: { type: 'string', enum: ['created', 'accepted', 'completed', 'rejected'] },
                },
              },
              reveals_pii_on_status: reveals,
            },
          ],
        },
      },
    });
  const LENIENT_CFG = withStatuses(NET, ['accepted', 'completed']);
  const STRICT_CFG = withStatuses(STRICT, ['accepted']);
  const onNetwork = (r: ExportActionRow, network: string): ExportActionRow => ({
    ...r,
    source_item_network: network,
    target_item_network: network,
  });

  it('a completed row from the network that reveals only on accepted is not exported, and leaks nothing', () => {
    const lenientRow = onNetwork(row(seekerA, myProvider, 'completed'), NET);
    const strictRow = onNetwork(
      row({ id: 's-b-strict', domain: 'seeker', owner: OTHER }, { id: 'p-me-strict', domain: 'provider', owner: ME }, 'completed'),
      STRICT,
    );
    const items = baseItems();
    items.set('s-b-strict', { ...item('s-b-strict', 'seeker', { beneficiary_name: 'R***', mobile_number: '98******11' }), item_network: STRICT });
    items.set('p-me-strict', { ...item('p-me-strict', 'provider', { organisation_name: 'Mine (strict)' }), item_network: STRICT });

    const r = okOf(
      buildExport(
        input({
          rows: [lenientRow, strictRow],
          items,
          getNetworkConfig: (id) => (id === NET ? LENIENT_CFG : id === STRICT ? STRICT_CFG : null),
          decrypt: (it) => ({ ...REAL['s-b'], ...REAL[it.item_id] }),
        }),
      ),
    );

    // The lenient network's completed row is exported and revealed…
    expect(r.records.map((rec) => rec[col(r, 'counterparty_item_id')])).toEqual(['s-a']);
    expect(r.records.flat()).toContain('Meera Kumari');
    // …the strict network's completed row never reaches the file, revealed or masked.
    expect(r.records.flat()).not.toContain('s-b-strict');
    expect(r.records.flat()).not.toContain('Ravi Das');
    expect(r.records.flat()).not.toContain('9876543211');
    expect(r.counts.skipped_not_enabled).toBe(1);
    expect(r.counts.revealed_count).toBe(1);
  });
});

describe('buildExport — skips', () => {
  it('counts cross-instance, missing and self rows instead of emitting them', () => {
    const remote = { ...seekerA, id: 's-remote', instance: 'http://peer.local' };
    const gone = { ...seekerA, id: 's-gone' };
    const mine = { id: 's-mine', domain: 'seeker', owner: ME }; // legacy two-domain account
    const r = okOf(
      buildExport(
        input({
          rows: [
            row(seekerA, myProvider),
            row(remote, myProvider),
            row(gone, myProvider),
            row(mine, myProvider),
          ],
        })
      )
    );
    expect(r.records).toHaveLength(1);
    expect(r.counts).toMatchObject({
      row_count: 1,
      skipped_cross_instance: 1,
      skipped_missing: 1,
      skipped_self: 1,
    });
  });
});

describe('buildExport — config failures are errors, not "not enabled"', () => {
  it('missing network config for a row → 500 NETWORK_CONFIG_UNAVAILABLE', () => {
    const r = buildExport(input({ rows: [row(seekerA, myProvider)], getNetworkConfig: () => null }));
    expect(r).toMatchObject({ ok: false, status: 500, error: 'NETWORK_CONFIG_UNAVAILABLE' });
  });

  it('missing counterparty network config → 500, not a thrown error', () => {
    const r = buildExport(
      input({
        rows: [row(seekerA, myProvider)],
        items: new Map([
          ...baseItems(),
          ['s-a', { ...baseItems().get('s-a')!, item_network: 'elsewhere' }],
        ]),
      })
    );
    expect(r).toMatchObject({ ok: false, status: 500, error: 'NETWORK_CONFIG_UNAVAILABLE' });
  });

  it('an undeclared interaction is reported, then treated as not exportable', () => {
    const onRuleError = vi.fn();
    const r = buildExport(
      input({ rows: [row(seekerA, myProvider, 'accepted', { action_type: 'apply' })], onRuleError })
    );
    expect(r).toMatchObject({ ok: false, status: 403, error: 'EXPORT_NOT_ENABLED' });
    expect(onRuleError).toHaveBeenCalledWith(expect.any(Error), expect.any(String));
  });
});

describe('buildExport — eligibility', () => {
  it('a seeker (no export entitlement) gets 403 EXPORT_NOT_ENABLED', () => {
    const meSeeker = { id: 's-me', domain: 'seeker', owner: ME };
    const items = baseItems();
    items.set('s-me', item('s-me', 'seeker', {}));
    const r = buildExport(input({ rows: [row(meSeeker, otherProvider)], items }));
    expect(r).toMatchObject({ ok: false, status: 403, error: 'EXPORT_NOT_ENABLED' });
  });

  it('rows on a non-exportable interaction are counted, not silently dropped', () => {
    const cfg = parseNetworkConfigDocument({
      id: NET,
      domains: CFG.domains.map((d) => ({ ...d, item_schemas: d.item_schemas })),
      actions: {
        connect: {
          interactions: [
            inter('seeker', 'provider', ['provider']),
            { ...inter('provider', 'seeker', ['provider']), export: undefined },
          ],
        },
      },
    });
    const r = okOf(
      buildExport(
        input({
          rows: [row(seekerA, myProvider), row(myProvider, seekerB)],
          getNetworkConfig: () => cfg,
        })
      )
    );
    expect(r.records).toHaveLength(1);
    expect(r.counts.skipped_not_enabled).toBe(1);
  });

  it('an interaction the network does not declare is not exportable', () => {
    const r = buildExport(
      input({ rows: [row(seekerA, myProvider, 'accepted', { action_type: 'apply' })] })
    );
    expect(r).toMatchObject({ ok: false, status: 403, error: 'EXPORT_NOT_ENABLED' });
  });
});

describe('buildExport — one counterparty type per file', () => {
  const spRows = () => [row(seekerA, mySP), row(otherProvider, mySP)];

  it('mixed seeker + provider counterparties → 400 with the types', () => {
    const r = buildExport(input({ rows: spRows() }));
    expect(r).toMatchObject({
      ok: false,
      status: 400,
      error: 'MIXED_COUNTERPARTY_TYPES',
      details: { counterparty_domains: ['provider', 'seeker'] },
    });
  });

  it('counterparty_domain selects one type', () => {
    const r = okOf(buildExport(input({ rows: spRows(), filters: { counterparty_domain: 'provider' } })));
    expect(r.counterparty?.domain).toBe('provider');
    expect(r.header.slice(FIXED_COLUMNS.length)).toEqual(['contact_name', 'organisation_name']);
    expect(r.records).toHaveLength(1);
  });
});

describe('buildExport — facets', () => {
  it('filters on a declared non-private field', () => {
    const r = okOf(
      buildExport(
        input({
          rows: [row(seekerA, myProvider), row(seekerB, myProvider)],
          filters: { facets: [{ field: 'gender', values: ['Male'] }] },
        })
      )
    );
    expect(r.records.map((rec) => rec[col(r, 'counterparty_item_id')])).toEqual(['s-b']);
  });

  it('ignores a facet on a private field (never filterable)', () => {
    const r = okOf(
      buildExport(
        input({
          rows: [row(seekerA, myProvider), row(seekerB, myProvider)],
          filters: { facets: [{ field: 'beneficiary_name', values: ['nobody'] }] },
        })
      )
    );
    expect(r.records).toHaveLength(2);
  });
});

describe('buildExport — search and domain facets (My Actions revamp)', () => {
  // Same rule as the list: unmasked names only.
  const visibleName = (it: ExportItem, revealed: boolean) => {
    if (it.item_domain === 'provider') return String(it.item_state.organisation_name ?? '') || null;
    return revealed ? String(REAL[it.item_id]?.beneficiary_name ?? '') || null : null;
  };

  it('q matches a revealed counterparty name', () => {
    const r = okOf(
      buildExport(
        input({
          rows: [row(seekerA, myProvider), row(seekerB, myProvider)],
          filters: { q: 'meera' },
          visibleName,
        })
      )
    );
    expect(r.records).toHaveLength(1);
    expect(r.records[0][col(r, 'counterparty_item_id')]).toBe('s-a');
  });

  it('q never matches a name that stays masked', () => {
    const paused = baseItems();
    paused.set('s-a', item('s-a', 'seeker', { beneficiary_name: 'M***' }, 'paused'));
    const r = okOf(
      buildExport(
        input({ rows: [row(seekerA, myProvider)], items: paused, filters: { q: 'meera' }, visibleName })
      )
    );
    expect(r.records).toHaveLength(0);
  });

  it('q with no name rule fails closed', () => {
    const r = okOf(buildExport(input({ rows: [row(seekerA, myProvider)], filters: { q: 'meera' } })));
    expect(r.records).toHaveLength(0);
  });

  it('a domain-qualified facet narrows only that counterparty domain', () => {
    const r = okOf(
      buildExport(
        input({
          rows: [row(seekerA, myProvider), row(seekerB, myProvider)],
          filters: { facets: [{ domain: 'seeker', field: 'gender', values: ['Male'] }] },
        })
      )
    );
    expect(r.records.map((rec) => rec[col(r, 'counterparty_item_id')])).toEqual(['s-b']);
  });
});
