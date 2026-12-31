import { describe, expect, it } from 'vitest';
import { pickLocale } from '@/network_labels';

const available = new Set(['en', 'hi', 'mr']);

describe('pickLocale', () => {
  it('honours q order and matches a region tag to its language', () => {
    expect(pickLocale('mr-IN;q=0.5, hi-IN;q=0.9', available)).toBe('hi');
    expect(pickLocale('MR', available)).toBe('mr');
  });

  it('keeps header order between equal weights and skips q=0', () => {
    expect(pickLocale('mr, hi', available)).toBe('mr');
    expect(pickLocale('mr;q=0, hi', available)).toBe('hi');
  });

  it('falls back to English when nothing matches or the header is absent or malformed', () => {
    expect(pickLocale('fr, de', available)).toBe('en');
    expect(pickLocale(undefined, available)).toBe('en');
    expect(pickLocale(';;,', available)).toBe('en');
  });
});
