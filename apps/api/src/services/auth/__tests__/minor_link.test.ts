import { beforeEach, describe, expect, it, vi } from 'vitest';

/** When a realm user left by a minor sign-up may be released to its contact's holder. */

const exists = vi.fn(async (_key: string) => 0);
vi.mock('@api/db/secondary/redis', () => ({ redis: { exists: (key: string) => exists(key) } }));

const findIdentitiesBySubject = vi.fn(async (_sub: string) => [] as unknown[]);
vi.mock('@/services/accounts/account_store', () => ({
  findIdentitiesBySubject: (sub: string) => findIdentitiesBySubject(sub),
}));

const readMinorSignupMark = vi.fn(async (_sub: string) => 'marked');
const setMinorSignupMark = vi.fn(async (_sub: string, _on: boolean) => undefined);
vi.mock('@/services/auth/participant_identity', () => ({
  readMinorSignupMark: (sub: string) => readMinorSignupMark(sub),
  setMinorSignupMark: (sub: string, on: boolean) => setMinorSignupMark(sub, on),
}));

const { releaseStrayMinorSignupMark } = await import('../minor_link.js');

beforeEach(() => {
  exists.mockReset().mockResolvedValue(0);
  findIdentitiesBySubject.mockReset().mockResolvedValue([]);
  readMinorSignupMark.mockReset().mockResolvedValue('marked');
  setMinorSignupMark.mockReset().mockResolvedValue(undefined);
});

describe('releaseStrayMinorSignupMark', () => {
  it('clears the mark on a marked user with no child row and no pending link', async () => {
    expect(await releaseStrayMinorSignupMark('sub')).toBe(true);
    expect(setMinorSignupMark).toHaveBeenCalledWith('sub', false);
  });

  it('keeps the mark while a pending link waits on the user', async () => {
    exists.mockResolvedValue(1);
    expect(await releaseStrayMinorSignupMark('sub')).toBe(false);
    expect(exists).toHaveBeenCalledWith('minorlink:sub');
    expect(setMinorSignupMark).not.toHaveBeenCalled();
  });

  it('keeps the mark when a child row is bound to the user', async () => {
    findIdentitiesBySubject.mockResolvedValue([{ id: 'child' }]);
    expect(await releaseStrayMinorSignupMark('sub')).toBe(false);
    expect(setMinorSignupMark).not.toHaveBeenCalled();
  });

  it('leaves an unmarked user alone', async () => {
    readMinorSignupMark.mockResolvedValue('unmarked');
    expect(await releaseStrayMinorSignupMark('sub')).toBe(false);
    expect(setMinorSignupMark).not.toHaveBeenCalled();
  });

  it('throws when Keycloak cannot be read', async () => {
    readMinorSignupMark.mockRejectedValue(new Error('down'));
    await expect(releaseStrayMinorSignupMark('sub')).rejects.toThrow('down');
  });
});
