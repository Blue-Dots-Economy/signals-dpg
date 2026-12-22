import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { personKey, setStorageIdentity } from '../person-storage';
import { getStoredActiveProfileId, setStoredActiveProfileId } from '../active-profile';
import { getCachedMatchScore, setCachedMatchScore } from '@/utils/match-score-cache';

describe('per-person storage on a shared sign-in (#1111)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => setStorageIdentity(null));

  it('the account holder keeps the keys from before', () => {
    expect(personKey('activeProfileId:blue_dot')).toBe('activeProfileId:blue_dot');
  });

  it('a child signed in as themselves gets keys of their own', () => {
    setStorageIdentity('c-1');
    expect(personKey('activeProfileId:blue_dot')).toBe('activeProfileId:blue_dot@c-1');
  });

  it('the active profile is kept per person', () => {
    setStoredActiveProfileId('blue_dot', 'guardian-profile');
    setStorageIdentity('c-1');
    expect(getStoredActiveProfileId('blue_dot')).toBeNull();
    setStoredActiveProfileId('blue_dot', 'child-profile');
    setStorageIdentity('c-2');
    expect(getStoredActiveProfileId('blue_dot')).toBeNull();
    setStorageIdentity(null);
    expect(getStoredActiveProfileId('blue_dot')).toBe('guardian-profile');
    setStorageIdentity('c-1');
    expect(getStoredActiveProfileId('blue_dot')).toBe('child-profile');
  });

  it('match scores are cached per person', () => {
    const score = { provider: 'test', score: 80 };
    setCachedMatchScore('mine', 'theirs', score);
    setStorageIdentity('c-1');
    expect(getCachedMatchScore('mine', 'theirs')).toBeNull();
    setStorageIdentity(null);
    expect(getCachedMatchScore('mine', 'theirs')?.score).toEqual(score);
  });
});
