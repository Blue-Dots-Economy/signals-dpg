import { describe, it, expect } from 'vitest';
import { actionConsentRow, guardianActionConsentRow } from '@/services/guardian_consent_rows';

const base = {
  actionType: 'apply',
  userId: 'usr_1',
  itemId: '11111111-1111-4111-8111-111111111111',
  actionId: '33333333-3333-4333-8333-333333333333',
  network: 'blue_dot',
  documentVersion: 2,
};

describe('actionConsentRow', () => {
  it('has no metadata for a local stage', () => {
    const row = actionConsentRow({ ...base, actionStage: 'accept', source: 'action' });
    expect(row).toMatchObject({ level: 'item', consentCategory: 'action', actionStage: 'accept', source: 'action' });
    expect(row).not.toHaveProperty('metadata');
  });

  it('names the other exchange on an exchange stage', () => {
    const row = actionConsentRow({ ...base, actionStage: 'exchange_accept', source: 'action', exchange: 'exchange-a.local' });
    expect(row).toMatchObject({ actionStage: 'exchange_accept', metadata: { exchange: 'exchange-a.local' } });
  });

  it('keeps the u18 variant next to the exchange for a guardian row', () => {
    const row = guardianActionConsentRow({ ...base, actionStage: 'exchange_initiate', exchange: 'exchange-b.local' });
    expect(row).toMatchObject({
      source: 'guardian',
      actionStage: 'exchange_initiate',
      metadata: { variant: 'u18', exchange: 'exchange-b.local' },
    });
  });
});
