import { beforeEach, describe, expect, it, vi } from 'vitest';
import { childLabelHash, decryptPiiBlob, encryptPiiBlob, getPiiKey } from '@dpg/auth';

/**
 * The child identity lookups and the child row insert, without a database.
 * `account_store.integration.test.ts` proves the SQL against Postgres; this
 * file pins what each function returns for each row set, which ids it refuses
 * before querying, and how a refused insert is reported.
 */

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));

const {
  deleteContactIfOrphan,
  findChildIdentities,
  findChildIdentityByContact,
  findChildIdentityOfAccount,
  findContactIdByValue,
  findIdentitiesBySubject,
  findIdentityForSubject,
  insertChildIdentity,
  readIdentityLabel,
} = await import('../account_store.js');

interface Op {
  kind: string;
  calls: { method: string; args: unknown[] }[];
}

const results: unknown[] = [];
const ops: Op[] = [];
let txError: unknown = null;

/** A query builder whose every step chains and whose await yields the next queued result. */
function builder(kind: string, args: unknown[]) {
  const op: Op = { kind, calls: [{ method: kind, args }] };
  ops.push(op);
  const result = results.shift() ?? [];
  const q: Record<string, unknown> = {
    then: (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(result).then(ok, fail),
  };
  for (const method of ['from', 'innerJoin', 'where', 'orderBy', 'limit', 'values', 'returning', 'set', 'for']) {
    q[method] = (...a: unknown[]) => {
      op.calls.push({ method, args: a });
      return q;
    };
  }
  return q;
}

interface FakeExec {
  select: (...a: unknown[]) => unknown;
  insert: (...a: unknown[]) => unknown;
  update: (...a: unknown[]) => unknown;
  delete: (...a: unknown[]) => unknown;
  transaction: (fn: (sp: FakeExec) => unknown) => Promise<unknown>;
}

const exec: FakeExec = {
  select: (...a: unknown[]) => builder('select', a),
  insert: (...a: unknown[]) => builder('insert', a),
  update: (...a: unknown[]) => builder('update', a),
  delete: (...a: unknown[]) => builder('delete', a),
  transaction: async (fn) => {
    if (txError) throw txError;
    return fn(exec);
  },
};
type Exec = Parameters<typeof findIdentitiesBySubject>[1];
type Tx = Parameters<typeof insertChildIdentity>[0];
const asExec = exec as unknown as Exec;
const asTx = exec as unknown as Tx;

const ID = '018f0000-0000-7000-8000-000000000001';
const ACCOUNT = '018f0000-0000-7000-8000-0000000000aa';
const CONTACT = '018f0000-0000-7000-8000-0000000000cc';
const owner = { id: ID, userId: ACCOUNT, role: 'owner', subjectContactId: null };
const child = { id: ID, userId: ACCOUNT, role: 'child', subjectContactId: CONTACT };

beforeEach(() => {
  results.length = 0;
  ops.length = 0;
  txError = null;
});

describe('findIdentitiesBySubject', () => {
  it('returns every row the query gives, in its order', async () => {
    results.push([owner, child]);
    expect(await findIdentitiesBySubject('kc-sub', asExec)).toEqual([owner, child]);
    expect(ops[0]?.calls.map((c) => c.method)).toEqual(['select', 'from', 'where', 'orderBy']);
  });

  it('returns an empty list for an unknown subject', async () => {
    expect(await findIdentitiesBySubject('kc-unknown', asExec)).toEqual([]);
  });
});

describe('findIdentityForSubject', () => {
  it('refuses a non-uuid id without querying', async () => {
    expect(await findIdentityForSubject('not-a-uuid', 'kc-sub', asExec)).toBeNull();
    expect(ops).toHaveLength(0);
  });

  it('returns the row when it belongs to the subject', async () => {
    results.push([child]);
    expect(await findIdentityForSubject(ID, 'kc-sub', asExec)).toEqual(child);
  });

  it('returns null when no row matches', async () => {
    expect(await findIdentityForSubject(ID, 'kc-other', asExec)).toBeNull();
  });
});

describe('findChildIdentities', () => {
  it('refuses a non-uuid account without querying', async () => {
    expect(await findChildIdentities('nope', asExec)).toEqual([]);
    expect(ops).toHaveLength(0);
  });

  it('returns the child rows of the account', async () => {
    results.push([child]);
    expect(await findChildIdentities(ACCOUNT, asExec)).toEqual([child]);
  });
});

describe('findChildIdentityByContact', () => {
  it('finds a child row by phone', async () => {
    results.push([child]);
    expect(await findChildIdentityByContact({ phone: '+919812345678' }, asExec)).toEqual(child);
    expect(ops[0]?.calls.map((c) => c.method)).toContain('innerJoin');
  });

  it('returns null when no child row signs in with the email', async () => {
    expect(await findChildIdentityByContact({ email: 'kid@example.com' }, asExec)).toBeNull();
  });
});

describe('findContactIdByValue', () => {
  it('returns the contact id for a phone', async () => {
    results.push([{ id: CONTACT }]);
    expect(await findContactIdByValue({ phone: '+919812345678' }, asExec)).toBe(CONTACT);
  });

  it('returns null for an email no contact holds', async () => {
    expect(await findContactIdByValue({ email: 'nobody@example.com' }, asExec)).toBeNull();
  });
});

describe('findChildIdentityOfAccount', () => {
  it('refuses a non-uuid child id or account id without querying', async () => {
    expect(await findChildIdentityOfAccount('bad', ACCOUNT, asExec)).toBeNull();
    expect(await findChildIdentityOfAccount(ID, 'bad', asExec)).toBeNull();
    expect(ops).toHaveLength(0);
  });

  it('returns the child row on the account', async () => {
    results.push([child]);
    expect(await findChildIdentityOfAccount(ID, ACCOUNT, asExec)).toEqual(child);
  });

  it('returns null when the row is not a child of that account', async () => {
    expect(await findChildIdentityOfAccount(ID, ACCOUNT, asExec)).toBeNull();
  });
});

describe('readIdentityLabel', () => {
  it('refuses a non-uuid id without querying', async () => {
    expect(await readIdentityLabel('bad', asExec)).toBeNull();
    expect(ops).toHaveLength(0);
  });

  it('decrypts the stored name of a child row', async () => {
    results.push([{ labelEnc: encryptPiiBlob('Asha', getPiiKey()) }]);
    expect(await readIdentityLabel(ID, asExec)).toBe('Asha');
  });

  it('returns null for an owner row, which has no name', async () => {
    results.push([{ labelEnc: null }]);
    expect(await readIdentityLabel(ID, asExec)).toBeNull();
  });

  it('returns null for an unknown id', async () => {
    expect(await readIdentityLabel(ID, asExec)).toBeNull();
  });
});

describe('insertChildIdentity', () => {
  const input = { subject: 'kc-sub', userId: ACCOUNT, subjectContactId: CONTACT, label: '  Asha ', actor: 'account:test' };

  it('inserts a child row with the trimmed, encrypted name and its hash', async () => {
    results.push([child]);
    expect(await insertChildIdentity(asTx, input)).toEqual({ ok: true, row: child });
    const values = ops[0]?.calls.find((c) => c.method === 'values')?.args[0] as Record<string, unknown>;
    expect(values).toMatchObject({
      provider: 'keycloak',
      subject: 'kc-sub',
      userId: ACCOUNT,
      role: 'child',
      subjectContactId: CONTACT,
      labelHash: childLabelHash('  Asha '),
      createdBy: 'account:test',
    });
    expect(decryptPiiBlob(values.labelEnc as string, getPiiKey())).toBe('Asha');
  });

  it('reports a second child of the same name as CHILD_NAME_TAKEN', async () => {
    txError = new Error('insert failed', {
      cause: { code: '23505', constraint: 'user_identities_child_name_unique' },
    });
    expect(await insertChildIdentity(asTx, input)).toEqual({ ok: false, code: 'CHILD_NAME_TAKEN' });
  });

  it('rethrows a unique violation on another constraint', async () => {
    txError = { code: '23505', constraint: 'user_identities_owner_unique' };
    await expect(insertChildIdentity(asTx, input)).rejects.toEqual(txError);
  });

  it('throws when the insert returns no row', async () => {
    await expect(insertChildIdentity(asTx, input)).rejects.toThrow('child identity insert returned no row');
  });
});

describe('deleteContactIfOrphan', () => {
  it('deletes an unused contact, checking accounts, child sign-ins and profile links', async () => {
    results.push([{ id: CONTACT }], [{ id: CONTACT }]);
    expect(await deleteContactIfOrphan(asTx, CONTACT)).toBe(true);
    const subqueries = ops.filter((op) => op.kind === 'select').slice(1);
    expect(subqueries).toHaveLength(3);
  });

  it('keeps a contact something still uses', async () => {
    results.push([{ id: CONTACT }], []);
    expect(await deleteContactIfOrphan(asTx, CONTACT)).toBe(false);
  });

  it('returns false for a contact that no longer exists', async () => {
    expect(await deleteContactIfOrphan(asTx, CONTACT)).toBe(false);
    expect(ops).toHaveLength(1);
  });

  it('returns false when a foreign key still points at the contact', async () => {
    results.push([{ id: CONTACT }]);
    txError = new Error('delete failed', { cause: { code: '23503' } });
    expect(await deleteContactIfOrphan(asTx, CONTACT)).toBe(false);
  });
});
