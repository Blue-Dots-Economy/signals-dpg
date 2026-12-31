import { describe, it, expect } from 'vitest';
import { ACTION_CONSENT_SENTINEL, withoutConsent } from '@/lib/action-api';

describe('withoutConsent', () => {
  it('drops the consent block and keeps the form fields', () => {
    const submitted = {
      cover_note: 'Hello',
      [ACTION_CONSENT_SENTINEL]: { acknowledged: true, version: 1 },
    };
    expect(withoutConsent(submitted)).toEqual({ cover_note: 'Hello' });
  });

  it('leaves data without a consent block unchanged', () => {
    expect(withoutConsent({})).toEqual({});
  });
});
