import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emailLookupHash, phoneLookupHash } from '../contact_lookup';
import { PiiCryptoError } from '../pii_crypto';
import { _resetPiiKeyCacheForTests } from '../pii_key';

const KEY = Buffer.alloc(32, 0x5c);

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    return err instanceof PiiCryptoError ? err.code : 'other';
  }
  return undefined;
};

describe('contact lookup hashes', () => {
  const original = process.env.SIGNALS_PII_KEY;

  beforeEach(() => {
    process.env.SIGNALS_PII_KEY = KEY.toString('base64');
    _resetPiiKeyCacheForTests();
  });

  afterEach(() => {
    if (original === undefined) delete process.env.SIGNALS_PII_KEY;
    else process.env.SIGNALS_PII_KEY = original;
    _resetPiiKeyCacheForTests();
  });

  it('gives one 64-hex hash per phone', () => {
    const a = phoneLookupHash('+919876543210');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(phoneLookupHash('+919876543210')).toBe(a);
    expect(phoneLookupHash('+919876543211')).not.toBe(a);
  });

  it('ignores case and surrounding spaces in an email', () => {
    expect(emailLookupHash(' A@B.org ')).toBe(emailLookupHash('a@b.org'));
  });

  it('refuses a phone that is not E.164', () => {
    expect(codeOf(() => phoneLookupHash('9876543210'))).toBe('INVALID_INPUT');
    expect(codeOf(() => phoneLookupHash('+91 98765 43210'))).toBe('INVALID_INPUT');
  });

  it('hashes with a subkey, not the PII key itself', () => {
    const plain = createHmac('sha256', KEY).update('+919876543210').digest('hex');
    expect(phoneLookupHash('+919876543210')).not.toBe(plain);
  });

  it('throws KEY_MISSING without a PII key', () => {
    delete process.env.SIGNALS_PII_KEY;
    _resetPiiKeyCacheForTests();
    expect(codeOf(() => phoneLookupHash('+919876543210'))).toBe('KEY_MISSING');
    expect(codeOf(() => emailLookupHash('a@b.org'))).toBe('KEY_MISSING');
  });
});
