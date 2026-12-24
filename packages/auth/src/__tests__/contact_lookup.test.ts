import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { childLabelHash, emailLookupHash, phoneLookupHash } from '../contact_lookup';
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

  it('refuses an empty or blank email', () => {
    expect(codeOf(() => emailLookupHash(''))).toBe('INVALID_INPUT');
    expect(codeOf(() => emailLookupHash('   '))).toBe('INVALID_INPUT');
  });

  it('never gives a phone and an email the same hash for the same text', () => {
    expect(emailLookupHash('+919876543210')).not.toBe(phoneLookupHash('+919876543210'));
  });

  it('keeps the stored hash format fixed', () => {
    expect(phoneLookupHash('+919876543210')).toBe('f4ef8d724254f387711bb68dada20c705536df6ad58c6bfaf24416401b926bfe');
    expect(emailLookupHash('a@b.org')).toBe('697fc92c2375f2de6ca1d8d487bda21d61ac4aae604abcb11bb52349915b0d3e');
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

  it('gives one child label hash per name, ignoring case and surrounding spaces', () => {
    const a = childLabelHash('Asha');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(childLabelHash('  aSHA ')).toBe(a);
    expect(childLabelHash('Ravi')).not.toBe(a);
  });

  it('keeps a child label hash apart from an email hash of the same text', () => {
    expect(childLabelHash('a@b.org')).not.toBe(emailLookupHash('a@b.org'));
  });

  it('refuses an empty child label with INVALID_INPUT', () => {
    expect(codeOf(() => childLabelHash('   '))).toBe('INVALID_INPUT');
  });
});
