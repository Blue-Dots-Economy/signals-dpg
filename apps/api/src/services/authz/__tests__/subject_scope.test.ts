import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { item_actions } from '@dpg/database';

const { rows, calls } = vi.hoisted(() => ({ rows: [] as unknown[][], calls: [] as string[] }));

vi.mock('@api/db/postgres/drizzle_config', () => {
  const result = () => rows.shift() ?? [];
  return {
    db: {
      select: () => {
        calls.push('select');
        return {
          from: () => ({
            where: () => {
              const q = Promise.resolve().then(result) as Promise<unknown[]> & { limit: () => Promise<unknown[]> };
              q.limit = async () => q;
              return q;
            },
          }),
        };
      },
    },
  };
});

const { isSubjectProfile, subjectProfileIds, subjectScopeCondition } = await import('../subject_scope.js');

const dialect = new PgDialect();
const ITEM = '018f0000-0000-7000-8000-000000000001';
const IDENTITY = '018f0000-0000-7000-8000-0000000000aa';

beforeEach(() => {
  rows.length = 0;
  calls.length = 0;
});

describe('subjectScopeCondition', () => {
  it('matches a subject link naming the identity row, on items by default', () => {
    const query = dialect.sqlToQuery(subjectScopeCondition(IDENTITY));
    expect(query.sql).toContain('exists (select 1 from "profile_contact"');
    expect(query.sql).toContain('"items"."item_id"');
    expect(query.sql).toContain('"subject_identity_id"');
    expect(query.params).toEqual(['subject', IDENTITY]);
  });

  it('joins on the column it is given', () => {
    const query = dialect.sqlToQuery(subjectScopeCondition(IDENTITY, item_actions.target_item_id));
    expect(query.sql).toContain('"item_actions"."target_item_id"');
    expect(query.sql).not.toContain('"items"."item_id"');
  });
});

describe('isSubjectProfile', () => {
  it('refuses a non-uuid item id without querying', async () => {
    expect(await isSubjectProfile('item-1', IDENTITY)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('is true when a subject link names the identity row', async () => {
    rows.push([{ id: 'link-1' }]);
    expect(await isSubjectProfile(ITEM, IDENTITY)).toBe(true);
  });

  it('is false when no link names it', async () => {
    expect(await isSubjectProfile(ITEM, IDENTITY)).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe('subjectProfileIds', () => {
  it('collects the linked profile ids once each', async () => {
    rows.push([{ itemId: 'a' }, { itemId: 'b' }, { itemId: 'a' }]);
    expect(await subjectProfileIds(IDENTITY)).toEqual(new Set(['a', 'b']));
  });

  it('is empty for an identity row with no profiles', async () => {
    expect((await subjectProfileIds(IDENTITY)).size).toBe(0);
  });
});
