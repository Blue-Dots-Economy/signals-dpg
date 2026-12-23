import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The `subject` link writes for minor profiles, without a database.
 * `profile_contacts.integration.test.ts` proves the rows in Postgres; this
 * file pins which outcome each set of existing links gives and what each
 * function writes.
 */

const findOrCreateContact = vi.fn(async () => 'contact-new');

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@/services/accounts/account_store', () => ({
  contactValueHashes: vi.fn(),
  deleteContactIfOrphan: vi.fn(),
  findOrCreateContact,
  readContactKeys: vi.fn(),
}));

const { addSubjectContact, assignSubjectProfile, claimSubjectProfiles, linkSubjectIdentity } = await import(
  '../profile_contacts.js'
);

interface Op {
  kind: string;
  calls: { method: string; args: unknown[] }[];
}

const results: unknown[] = [];
const ops: Op[] = [];

/** A query builder whose every step chains and whose await yields the next queued result. */
function builder(kind: string, args: unknown[]) {
  const op: Op = { kind, calls: [{ method: kind, args }] };
  ops.push(op);
  const result = results.shift() ?? [];
  const q: Record<string, unknown> = {
    then: (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(result).then(ok, fail),
  };
  for (const method of ['from', 'where', 'values', 'returning', 'set', 'for', 'onConflictDoNothing']) {
    q[method] = (...a: unknown[]) => {
      op.calls.push({ method, args: a });
      return q;
    };
  }
  return q;
}

const tx = {
  select: (...a: unknown[]) => builder('select', a),
  insert: (...a: unknown[]) => builder('insert', a),
  update: (...a: unknown[]) => builder('update', a),
};
const asTx = tx as unknown as Parameters<typeof addSubjectContact>[0];

const valuesOf = (op: Op | undefined) => op?.calls.find((c) => c.method === 'values')?.args[0];
const setOf = (op: Op | undefined) => op?.calls.find((c) => c.method === 'set')?.args[0];
const methods = (op: Op | undefined) => op?.calls.map((c) => c.method);

const item = { itemId: 'item-1', itemNetwork: 'blue_dot', itemDomain: 'seeker', itemType: 'profile_1.0' };
const subjectRow = { ...item, role: 'subject', createdBy: 'account:guardian' };

beforeEach(() => {
  results.length = 0;
  ops.length = 0;
  findOrCreateContact.mockClear();
});

describe('addSubjectContact', () => {
  it('links the found or created contact with no child row', async () => {
    await addSubjectContact(asTx, { ...item, value: { phone: '+919812345678' }, actor: 'account:guardian' });
    expect(findOrCreateContact).toHaveBeenCalledWith(asTx, { phone: '+919812345678' }, 'account:guardian');
    expect(valuesOf(ops[0])).toEqual({ ...subjectRow, contactId: 'contact-new', subjectIdentityId: null });
    expect(methods(ops[0])).toContain('onConflictDoNothing');
  });

  it('carries the child row when one is given', async () => {
    await addSubjectContact(asTx, {
      ...item,
      value: { email: 'kid@example.com' },
      subjectIdentityId: 'identity-1',
      actor: 'account:guardian',
    });
    expect(valuesOf(ops[0])).toMatchObject({ contactId: 'contact-new', subjectIdentityId: 'identity-1' });
  });
});

describe('linkSubjectIdentity', () => {
  it('links the given contact and child row without creating a contact', async () => {
    await linkSubjectIdentity(asTx, {
      ...item,
      contactId: 'contact-child',
      subjectIdentityId: 'identity-1',
      actor: 'account:guardian',
    });
    expect(findOrCreateContact).not.toHaveBeenCalled();
    expect(valuesOf(ops[0])).toEqual({ ...subjectRow, contactId: 'contact-child', subjectIdentityId: 'identity-1' });
  });
});

describe('claimSubjectProfiles', () => {
  it('sets the child row on the claimed links and counts them', async () => {
    // The subquery select is built first and takes no result; the update takes the second.
    results.push([], [{ id: 'link-1' }, { id: 'link-2' }]);
    const claimed = await claimSubjectProfiles(asTx, {
      guardianId: 'guardian-1',
      contactId: 'contact-child',
      identityId: 'identity-1',
    });
    expect(claimed).toBe(2);
    const update = ops.find((op) => op.kind === 'update');
    expect(setOf(update)).toEqual({ subjectIdentityId: 'identity-1' });
    expect(methods(update)).toEqual(['update', 'set', 'where', 'returning']);
  });

  it('returns 0 when nothing is left to claim', async () => {
    expect(
      await claimSubjectProfiles(asTx, { guardianId: 'guardian-1', contactId: 'contact-child', identityId: 'identity-1' }),
    ).toBe(0);
  });
});

describe('assignSubjectProfile', () => {
  const identity = { id: 'identity-1', subjectContactId: 'contact-child' };
  const input = { item, identity, actor: 'account:guardian' };

  it('refuses a profile whose subject link already names a child', async () => {
    results.push([{ id: 'link-1', contactId: 'contact-child', subjectIdentityId: 'identity-2' }]);
    expect(await assignSubjectProfile(asTx, input)).toEqual({ ok: false, code: 'PROFILE_ALREADY_ASSIGNED' });
    expect(ops).toHaveLength(1);
    expect(methods(ops[0])).toContain('for');
  });

  it('refuses a subject link on a contact other than the child sign-in contact', async () => {
    results.push([{ id: 'link-1', contactId: 'contact-other', subjectIdentityId: null }]);
    expect(await assignSubjectProfile(asTx, input)).toEqual({ ok: false, code: 'SUBJECT_CONTACT_MISMATCH' });
    expect(ops).toHaveLength(1);
  });

  it('adds a subject link on the child contact when the profile has none', async () => {
    expect(await assignSubjectProfile(asTx, input)).toEqual({ ok: true });
    expect(ops[1]?.kind).toBe('insert');
    expect(valuesOf(ops[1])).toEqual({ ...subjectRow, contactId: 'contact-child', subjectIdentityId: 'identity-1' });
  });

  it('sets the child row on the existing unassigned links', async () => {
    results.push([
      { id: 'link-1', contactId: 'contact-child', subjectIdentityId: null },
      { id: 'link-2', contactId: 'contact-child', subjectIdentityId: null },
    ]);
    expect(await assignSubjectProfile(asTx, input)).toEqual({ ok: true });
    expect(ops[1]?.kind).toBe('update');
    expect(setOf(ops[1])).toEqual({ subjectIdentityId: 'identity-1' });
  });
});
