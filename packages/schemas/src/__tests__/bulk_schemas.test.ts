import { describe, it, expect } from 'vitest';
import {
  BulkPerformActionResponseSchema,
  BulkUpdateActionStatusResponseSchema,
} from '../api/bulk_schemas';

describe('bulk response schemas', () => {
  it('accepts a mixed envelope (success + error)', () => {
    const parsed = BulkUpdateActionStatusResponseSchema.parse({
      results: [
        { index: 0, status: 'success', action_id: 'a', action_type: 'connect', action_status: 'accepted', update_count: 1 },
        { index: 1, status: 'error', error: 'INVALID_PAYLOAD', message: 'bad' },
      ],
      summary: { total: 2, succeeded: 1, failed: 1 },
    });
    expect(parsed.results).toHaveLength(2);
  });

  it('keeps sent_to on a GUARDIAN_OTP_REQUIRED error entry', () => {
    const parsed = BulkUpdateActionStatusResponseSchema.parse({
      results: [
        { index: 0, status: 'error', error: 'GUARDIAN_OTP_REQUIRED', message: 'sent', sent_to: '******7347' },
      ],
      summary: { total: 1, succeeded: 0, failed: 1 },
    });
    expect(parsed.results[0]).toMatchObject({ sent_to: '******7347' });
  });

  it('rejects a success entry missing a required field', () => {
    expect(() =>
      BulkUpdateActionStatusResponseSchema.parse({
        results: [{ index: 0, status: 'success', action_id: 'a' }],
        summary: { total: 1, succeeded: 1, failed: 0 },
      }),
    ).toThrow();
  });

  it('accepts perform + update envelopes', () => {
    expect(
      BulkPerformActionResponseSchema.parse({
        results: [
          {
            index: 0,
            status: 'success',
            action_id: 'a',
            action_type: 'connect',
            action_status: 'created',
            update_count: 0,
            source_item_id: 's',
            target_item_id: 't',
          },
        ],
        summary: { total: 1, succeeded: 1, failed: 0 },
      }).results,
    ).toHaveLength(1);

    expect(
      BulkUpdateActionStatusResponseSchema.parse({
        results: [
          {
            index: 0,
            status: 'success',
            action_id: 'a',
            action_type: 'connect',
            action_status: 'accepted',
            update_count: 1,
          },
        ],
        summary: { total: 1, succeeded: 1, failed: 0 },
      }).results,
    ).toHaveLength(1);
  });
});

describe('update-status exchange block (C114)', () => {
  const entry = { index: 0, status: 'success', action_id: 'a', action_type: 'apply', action_status: 'accepted', update_count: 1 };
  const envelope = (exchange: unknown) => ({
    results: [{ ...entry, exchange }],
    summary: { total: 1, succeeded: 1, failed: 0 },
  });

  it('keeps a status block with the contact, a prepared cancel and a contact block', () => {
    for (const exchange of [
      { peer: 'exchange-a.local', kind: 'status', action_id: 'a', action_status: 'accepted', update_count: 1, contact: { name: 'Asha' } },
      { peer: 'exchange-b.local', kind: 'cancel', action_id: 'a', action_status: 'cancelled' },
      { peer: 'exchange-b.local', kind: 'contact', action_id: 'a', contact: { email: 'a@example.org' } },
    ]) {
      expect(BulkUpdateActionStatusResponseSchema.parse(envelope(exchange)).results[0]).toMatchObject({ exchange });
    }
  });

  it('refuses an unknown kind', () => {
    expect(() => BulkUpdateActionStatusResponseSchema.parse(envelope({ peer: 'p', kind: 'other', action_id: 'a' }))).toThrow();
  });
});
