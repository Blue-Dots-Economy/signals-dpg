import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseConsentConfigDocument } from '../consent_config';

const valid = {
  documents: {
    terms: {
      current_version: 2,
      versions: [
        { version: 1, title: 'T', content: '# v1', effective_from: '2026-06-01' },
        { version: 2, title: 'T', content: '# v2', effective_from: '2026-07-01' },
      ],
    },
    privacy: {
      current_version: 1,
      versions: [{ version: 1, title: 'P', content: '# p', effective_from: '2026-06-01' }],
    },
    profile_creation: {
      current_version: 1,
      versions: [{ version: 1, statement: 'I agree', effective_from: '2026-06-01' }],
    },
  },
  actions: {
    connect: {
      initiate: { current_version: 1, versions: [{ version: 1, statement: 'init', effective_from: '2026-06-01' }] },
      accept: { current_version: 1, versions: [{ version: 1, statement: 'acc', effective_from: '2026-06-01' }] },
    },
  },
};

describe('parseConsentConfigDocument', () => {
  it('accepts a valid config', () => {
    const parsed = parseConsentConfigDocument(valid);
    expect(parsed.documents.terms.current_version).toBe(2);
    expect(parsed.actions?.connect?.initiate.versions).toHaveLength(1);
  });

  it('rejects current_version not present in versions', () => {
    const bad = structuredClone(valid);
    bad.documents.terms.current_version = 99;
    expect(() => parseConsentConfigDocument(bad)).toThrow();
  });

  it('rejects duplicate version ints in one document', () => {
    const bad = structuredClone(valid);
    bad.documents.privacy.versions.push({ version: 1, title: 'P', content: 'dup', effective_from: '2026-08-01' });
    expect(() => parseConsentConfigDocument(bad)).toThrow();
  });

  it('allows actions to be omitted (network with no actions)', () => {
    const noActions = structuredClone(valid);
    delete (noActions as { actions?: unknown }).actions;
    expect(() => parseConsentConfigDocument(noActions)).not.toThrow();
  });
});

describe('exchange statements (C112)', () => {
  const statement = (text: string) => ({
    current_version: 1,
    versions: [{ version: 1, statement: text, effective_from: '2026-12-24' }],
  });

  it('keeps exchange_initiate and exchange_accept, which are optional', () => {
    const withExchange = structuredClone(valid) as typeof valid & {
      actions: Record<string, Record<string, unknown>>;
    };
    withExchange.actions.connect.exchange_initiate = statement('to __EXCHANGE__');
    withExchange.actions.connect.exchange_accept = statement('from __EXCHANGE__');
    const parsed = parseConsentConfigDocument(withExchange);
    expect(parsed.actions?.connect?.exchange_initiate?.versions[0]?.statement).toBe('to __EXCHANGE__');
    expect(parsed.actions?.connect?.exchange_accept?.current_version).toBe(1);

    expect(parseConsentConfigDocument(valid).actions?.connect?.exchange_accept).toBeUndefined();
  });

  it('keeps a full notice (title and content) on an exchange stage', () => {
    const withNotice = structuredClone(valid) as typeof valid & {
      actions: Record<string, Record<string, unknown>>;
    };
    withNotice.actions.connect.exchange_initiate = {
      current_version: 1,
      versions: [{ version: 1, statement: 'I agree', title: 'Sharing with __EXCHANGE__', content: '**1. Who**', effective_from: '2026-12-28' }],
    };
    withNotice.actions.connect.exchange_accept = statement('from __EXCHANGE__');
    const v = parseConsentConfigDocument(withNotice).actions?.connect?.exchange_initiate?.versions[0];
    expect(v).toMatchObject({ title: 'Sharing with __EXCHANGE__', content: '**1. Who**', statement: 'I agree' });
  });

  it('refuses a notice title without content', () => {
    const half = structuredClone(valid) as typeof valid & { actions: Record<string, Record<string, unknown>> };
    half.actions.connect.exchange_initiate = {
      current_version: 1,
      versions: [{ version: 1, statement: 'I agree', title: 'Only a title', effective_from: '2026-12-28' }],
    };
    expect(() => parseConsentConfigDocument(half)).toThrow();
  });

  it('every example consent config has both statements for every action type', () => {
    const root = resolve(__dirname, '../../../../examples/schemas');
    for (const network of ['blue_dot', 'purple_dot', 'yellow_dot']) {
      const parsed = parseConsentConfigDocument(
        JSON.parse(readFileSync(resolve(root, network, 'consent.json'), 'utf8')),
      );
      const actions = Object.entries(parsed.actions ?? {});
      expect(actions.length).toBeGreaterThan(0);
      for (const [, stages] of actions) {
        expect(stages.exchange_initiate?.versions[0]?.statement).toContain('__EXCHANGE__');
        expect(stages.exchange_initiate?.versions[0]?.statement).toContain('__COUNTERPARTY__');
        expect(stages.exchange_accept?.versions[0]?.statement).toContain('__EXCHANGE__');
        expect(stages.exchange_accept?.versions[0]?.statement).toContain('__COUNTERPARTY__');
        // The current version carries the full notice the user reads first.
        for (const doc of [stages.exchange_initiate, stages.exchange_accept]) {
          const current = doc?.versions.find((v) => v.version === doc.current_version);
          expect(current?.title).toBeTruthy();
          expect(current?.content).toContain('__EXCHANGE__');
        }
      }
    }
  });
});

describe('u18_documents', () => {
  const u18 = {
    terms: {
      current_version: 1,
      versions: [{ version: 1, title: 'U18 T', content: '# u18 terms', effective_from: '2026-07-01' }],
    },
    privacy: {
      current_version: 1,
      versions: [{ version: 1, title: 'U18 P', content: '# u18 privacy', effective_from: '2026-07-01' }],
    },
    profile_creation: {
      current_version: 1,
      versions: [{ version: 1, statement: 'Guardian agrees to profile creation', effective_from: '2026-07-01' }],
    },
    guardian_declaration: {
      current_version: 1,
      versions: [{ version: 1, statement: 'I confirm the named guardian is my parent/guardian', effective_from: '2026-07-01' }],
    },
  };

  it('accepts a config with a full u18_documents block', () => {
    const parsed = parseConsentConfigDocument({ ...valid, u18_documents: u18 });
    expect(parsed.u18_documents?.guardian_declaration.current_version).toBe(1);
  });

  it('still accepts a config with NO u18_documents (optional)', () => {
    const parsed = parseConsentConfigDocument(valid);
    expect(parsed.u18_documents).toBeUndefined();
  });

  it('rejects a u18_documents block missing guardian_declaration', () => {
    const { guardian_declaration: _drop, ...noDecl } = u18;
    expect(() => parseConsentConfigDocument({ ...valid, u18_documents: noDecl })).toThrow();
  });
});
