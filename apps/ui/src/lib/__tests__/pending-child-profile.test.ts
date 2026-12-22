import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  clearPendingChildBirthYear,
  setPendingChildBirthYear,
  takePendingChildBirthYear,
} from '../pending-child-profile';

describe('pending child birth year', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps it for this tab only (sessionStorage), never in localStorage', () => {
    setPendingChildBirthYear(2014);
    expect(sessionStorage.getItem('pendingChildBirthYear')).toBe('2014');
    expect(localStorage.getItem('pendingChildBirthYear')).toBeNull();
  });

  it('is read once', () => {
    setPendingChildBirthYear(2014);
    expect(takePendingChildBirthYear()).toBe(2014);
    expect(takePendingChildBirthYear()).toBeNull();
  });

  it('ignores and drops a value that is not a year', () => {
    sessionStorage.setItem('pendingChildBirthYear', 'abc');
    expect(takePendingChildBirthYear()).toBeNull();
    expect(sessionStorage.getItem('pendingChildBirthYear')).toBeNull();
  });

  it('clears on request', () => {
    setPendingChildBirthYear(2014);
    clearPendingChildBirthYear();
    expect(takePendingChildBirthYear()).toBeNull();
  });

  it('treats unavailable storage as nothing parked', () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => setPendingChildBirthYear(2014)).not.toThrow();
    expect(takePendingChildBirthYear()).toBeNull();
  });
});
