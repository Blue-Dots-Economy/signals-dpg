import { describe, it, expect, vi } from 'vitest';

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));

vi.mock('@api/db/postgres/schema', () => ({
  consent_record: {
    id: 'consent_record.id',
    userId: 'consent_record.userId',
    level: 'consent_record.level',
    network: 'consent_record.network',
    consentCategory: 'consent_record.consentCategory',
    itemId: 'consent_record.itemId',
    decision: 'consent_record.decision',
    seq: 'consent_record.seq',
  },
}));

import {
  hasAcceptedTermsAndPrivacy,
  hasAcceptedProfileConsent,
  latestProfileConsentDecision,
} from '../consent_acceptance';

/**
 * Fake drizzle executor. `hasAcceptedTermsAndPrivacy` ends its chain at
 * `.orderBy()`, `hasAcceptedProfileConsent` ends at `.limit()`, so the object
 * returned by `orderBy()` is both awaitable and `.limit()`-able. Rows are
 * given newest first, as the query orders them.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeExec(rows: unknown[]): any {
  const ordered = {
    then: (res: (v: unknown) => unknown) => Promise.resolve(rows).then(res),
    limit: () => Promise.resolve(rows),
  };
  return {
    select: () => ({ from: () => ({ where: () => ({ orderBy: () => ordered }) }) }),
  };
}

describe('hasAcceptedTermsAndPrivacy', () => {
  it('true when BOTH terms and privacy rows exist', async () => {
    const exec = makeExec([{ category: 'terms', decision: 'given' }, { category: 'privacy', decision: 'given' }]);

    await expect(
      hasAcceptedTermsAndPrivacy(exec, 'u1', 'blue_dot'),
    ).resolves.toBe(true);
  });

  it('false when only terms is accepted', async () => {
    const exec = makeExec([{ category: 'terms', decision: 'given' }]);

    await expect(
      hasAcceptedTermsAndPrivacy(exec, 'u1', 'blue_dot'),
    ).resolves.toBe(false);
  });

  it('false when only privacy is accepted', async () => {
    const exec = makeExec([{ category: 'privacy', decision: 'given' }]);

    await expect(
      hasAcceptedTermsAndPrivacy(exec, 'u1', 'blue_dot'),
    ).resolves.toBe(false);
  });

  it('false when nothing is accepted', async () => {
    const exec = makeExec([]);

    await expect(
      hasAcceptedTermsAndPrivacy(exec, 'u1', 'blue_dot'),
    ).resolves.toBe(false);
  });

  it('false when the latest terms row is a withdrawal', async () => {
    const exec = makeExec([
      { category: 'terms', decision: 'withdrawn' },
      { category: 'privacy', decision: 'given' },
      { category: 'terms', decision: 'given' },
    ]);

    await expect(hasAcceptedTermsAndPrivacy(exec, 'u1', 'blue_dot')).resolves.toBe(false);
  });

  it('tolerates duplicate rows for the same category (insert-only ledger)', async () => {
    // Re-acceptance adds rows rather than replacing them.
    const exec = makeExec([
      { category: 'terms', decision: 'given' },
      { category: 'terms', decision: 'given' },
      { category: 'privacy', decision: 'given' },
    ]);

    await expect(
      hasAcceptedTermsAndPrivacy(exec, 'u1', 'blue_dot'),
    ).resolves.toBe(true);
  });
});

describe('hasAcceptedProfileConsent', () => {
  it('true when a profile_creation row exists for the item', async () => {
    const exec = makeExec([{ decision: 'given' }]);

    await expect(hasAcceptedProfileConsent(exec, 'item-1')).resolves.toBe(true);
  });

  it('false when the latest row for the item is a withdrawal', async () => {
    await expect(hasAcceptedProfileConsent(makeExec([{ decision: 'withdrawn' }]), 'item-1')).resolves.toBe(false);
  });

  it('false when no row exists for the item', async () => {
    const exec = makeExec([]);

    await expect(hasAcceptedProfileConsent(exec, 'item-1')).resolves.toBe(
      false,
    );
  });
});

describe('latestProfileConsentDecision', () => {
  it('tells a withdrawal from no record at all', async () => {
    await expect(latestProfileConsentDecision(makeExec([{ decision: 'withdrawn' }]), 'item-1')).resolves.toBe('withdrawn');
    await expect(latestProfileConsentDecision(makeExec([]), 'item-1')).resolves.toBeNull();
  });
});
