/**
 * #1208 — a person named on a profile signs in and works with it, against
 * Postgres and the item routes: read (with the owner-visible private fields),
 * list ("my profiles" with the access marker), edit and pause, recorded as the
 * acting account. Refused (404, never 403) to a stranger, after the link is
 * removed, on a retired profile and on a profile with a subject birth year.
 * Also checks the action scope's id lookup and the contact-added notice.
 *
 * The suite adds `named_contacts` to the served primary domain by wrapping
 * `getNetworkConfigById`, using the first schema field whose generated value
 * is a phone.
 *
 *   pnpm --filter api test:integration src/routes/v1/item/__tests__/named_contact_access.integration.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { and, eq, inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { phoneLookupHash } from '@dpg/auth';
import { generateMinimalItemState, resolveBindings, type ResolvedBinding } from '../../__tests__/integration_helpers';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

const { named, notifySpy } = vi.hoisted(() => ({
  named: { domain: null as string | null, field: null as string | null },
  notifySpy: vi.fn(),
}));

vi.mock('@/utils/notificationClient', () => ({ getNotificationClient: () => undefined }));
vi.mock('@/notifications/notify_added_contacts', () => ({ notifyAddedContacts: notifySpy }));

// Auth is stubbed: a header names the signed-in account.
vi.mock('@api/plugins/auth/auth_middleware', () => {
  const stub = async (request: FastifyRequest) => {
    const id = request.headers['x-test-user'];
    if (typeof id === 'string') Object.assign(request, { user: { id, email: `${id}@example.test`, name: 'T', role: 'user' } });
  };
  return { auth_middleware: stub, auth_middleware_if_enabled: stub };
});
vi.mock('@/middleware/acting_org_optional', () => ({ acting_org_preHandler_optional: async () => undefined }));

vi.mock('@/network_configs', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/network_configs')>();
  return {
    ...real,
    getNetworkConfigById: async (id: string) => {
      const cfg = await real.getNetworkConfigById(id);
      if (named.domain === null || named.field === null) return cfg;
      return {
        ...cfg,
        domains: cfg.domains.map((d) =>
          d.id === named.domain ? { ...d, named_contacts: [{ role: 'hiring_manager', phone: named.field ?? '' }] } : d,
        ),
      };
    },
  };
});

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;
const PHONE = /^\+[1-9][0-9]{9,14}$/;

let seq = 0;
const freshPhone = (): string => {
  seq += 1;
  return `+9197${String(Date.now() % 1_000_000).padStart(6, '0')}${String(seq).padStart(2, '0')}`;
};

describeIf('named-contact access to a profile (integration)', () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let schema: typeof import('@api/db/postgres/schema');
  let itemsTable: typeof import('@dpg/database').items;
  let accountStore: typeof import('@/services/accounts/account_store');
  let namedContact: typeof import('@/services/authz/named_contact');
  let primary: ResolvedBinding;
  let phoneField: string | undefined;

  const listen_port = Number(process.env.API_PORT ?? 2742);
  const accounts: string[] = [];
  const phones: string[] = [];

  beforeAll(async () => {
    db = (await import('@api/db/postgres/drizzle_config')).db;
    schema = await import('@api/db/postgres/schema');
    const database_pkg = await import('@dpg/database');
    itemsTable = database_pkg.items;
    accountStore = await import('@/services/accounts/account_store');
    namedContact = await import('@/services/authz/named_contact');
    primary = (await resolveBindings()).primary;
    await database_pkg.ensureItemPartition(db, primary.network, primary.domain);
    const minimal = generateMinimalItemState(primary.schema);
    phoneField = Object.keys(minimal).find((k) => typeof minimal[k] === 'string' && PHONE.test(String(minimal[k])));
    named.domain = primary.domain;
    named.field = phoneField ?? null;

    const items_routes_mod = await import('../items_routes.js');
    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(items_routes_mod.default, { prefix: '/api/v1/items' });
    await app.listen({ port: listen_port, host: '127.0.0.1' });
  });

  afterAll(async () => {
    try {
      if (accounts.length > 0) {
        await deleteConsentRecords(inArray(schema.consent_record.userId, accounts));
        await db.delete(itemsTable).where(inArray(itemsTable.created_by, accounts));
        await db.delete(schema.profile_contact).where(inArray(schema.profile_contact.createdBy, accounts.map((a) => `account:${a}`)));
        await Promise.all(accounts.map((id) => accountStore.deleteAccount(id)));
      }
      if (phones.length > 0) {
        await db.delete(schema.contact).where(inArray(schema.contact.phoneHash, phones.map((p) => phoneLookupHash(p))));
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('named contact access cleanup failed:', err);
    }
    if (app) await app.close();
  });

  async function newAccount(phone: string | null): Promise<string> {
    const id = randomUUID();
    const result = await accountStore.createAccount({
      id,
      accountType: 'participant',
      subject: `sub-${id}`,
      name: 'Named Access',
      email: phone === null ? `nca-${id.slice(0, 8)}@signals.local` : null,
      emailVerified: phone === null,
      phone,
      phoneVerified: phone !== null,
      actor: 'service:integration-test',
      account: { age: 30 },
    });
    if (!result.ok) throw new Error(`seed failed: ${result.code}`);
    accounts.push(id);
    return id;
  }

  const tracked = (phone: string): string => {
    phones.push(phone);
    return phone;
  };
  const stateWith = (phone: string): Record<string, unknown> => ({
    ...generateMinimalItemState(primary.schema),
    [phoneField ?? '']: phone,
  });
  const headers = (key: string) => ({ 'x-test-user': key, 'content-type': 'application/json' });

  async function createProfile(owner: string, phone: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/items',
      headers: headers(owner),
      payload: {
        item_network: primary.network,
        item_domain: primary.domain,
        item_type: primary.item_type,
        item_state: stateWith(phone),
        consent: { category: 'profile_creation', version: 1 },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { item_id: string }).item_id;
  }

  const getItem = (caller: string, itemId: string, query = '') =>
    app.inject({ method: 'GET', url: `/api/v1/items/${itemId}${query}`, headers: { 'x-test-user': caller } });

  const versionOf = async (itemId: string): Promise<number> => {
    const [row] = await db.select({ v: itemsTable.version }).from(itemsTable).where(eq(itemsTable.item_id, itemId));
    return row?.v ?? 0;
  };

  /** An owner with a profile naming a fresh phone, and the account signed in on that phone. */
  async function namedSetup() {
    const owner = await newAccount(null);
    const phone = tracked(freshPhone());
    const itemId = await createProfile(owner, phone);
    const namedId = await newAccount(phone);
    return { owner, phone, itemId, namedId };
  }

  it('lets the named contact read the profile, with its private fields and the access marker', async () => {
    expect(phoneField, 'no field with a phone value in the primary item schema').toBeDefined();
    const { itemId, namedId } = await namedSetup();
    const res = await getItem(namedId, itemId, '?reveal=private_state');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ item_id: itemId, access: 'named_contact', named_contact_roles: ['hiring_manager'] });
    const audit = await db
      .select({ viewer: schema.pii_reveal_audit.viewerUserId })
      .from(schema.pii_reveal_audit)
      .where(eq(schema.pii_reveal_audit.revealedItemId, itemId));
    expect(audit.map((a) => a.viewer)).toContain(namedId);
  });

  it('lists the profile under the named contact\'s profiles, and the owner sees it as theirs', async () => {
    expect(phoneField, 'no field with a phone value in the primary item schema').toBeDefined();
    const { owner, itemId, namedId } = await namedSetup();
    const mine = await app.inject({ method: 'GET', url: '/api/v1/items?limit=100', headers: { 'x-test-user': namedId } });
    expect(mine.statusCode, mine.body).toBe(200);
    const row = (mine.json() as { data: Array<{ item_id: string; access?: string }> }).data.find((d) => d.item_id === itemId);
    expect(row?.access).toBe('named_contact');

    const owned = await getItem(owner, itemId);
    expect(owned.json()).toMatchObject({ access: 'owner' });
    expect(owned.json()).not.toHaveProperty('named_contact_roles');
  });

  it('lets the named contact edit and pause the profile, recorded as them', async () => {
    expect(phoneField, 'no field with a phone value in the primary item schema').toBeDefined();
    const { owner, itemId, namedId } = await namedSetup();
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/items/${itemId}`,
      headers: { 'x-test-user': namedId, 'content-type': 'application/merge-patch+json', 'if-match': `"${await versionOf(itemId)}"` },
      payload: { item_locations: [{ lat: 12.97, lng: 77.59 }] },
    });
    expect(patch.statusCode, patch.body).toBe(200);
    const pause = await app.inject({
      method: 'POST',
      url: `/api/v1/items/${itemId}/lifecycle`,
      headers: { ...headers(namedId), 'if-match': `"${await versionOf(itemId)}"` },
      payload: { action: 'pause' },
    });
    expect([200, 409], pause.body).toContain(pause.statusCode);
    const [row] = await db
      .select({ created_by: itemsTable.created_by, updated_by: itemsTable.updated_by })
      .from(itemsTable)
      .where(eq(itemsTable.item_id, itemId));
    expect(row?.created_by).toBe(owner);
    expect(row?.updated_by).toBe(`account:${namedId}`);
  });

  it('answers 404 to a stranger', async () => {
    expect(phoneField, 'no field with a phone value in the primary item schema').toBeDefined();
    const { itemId } = await namedSetup();
    const stranger = await newAccount(tracked(freshPhone()));
    expect((await getItem(stranger, itemId)).statusCode).toBe(404);
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/items/${itemId}`,
      headers: { 'x-test-user': stranger, 'content-type': 'application/merge-patch+json', 'if-match': '*' },
      payload: { item_locations: [{ lat: 12.97, lng: 77.59 }] },
    });
    expect(patch.statusCode).toBe(404);
    expect(await namedContact.namedContactProfileIds(stranger)).not.toContain(itemId);
  });

  it('ends access when the owner removes the contact from the profile', async () => {
    expect(phoneField, 'no field with a phone value in the primary item schema').toBeDefined();
    const { owner, itemId, namedId } = await namedSetup();
    expect(await namedContact.namedContactProfileIds(namedId)).toContain(itemId);
    const other = tracked(freshPhone());
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/items/${itemId}`,
      headers: { 'x-test-user': owner, 'content-type': 'application/merge-patch+json', 'if-match': '*' },
      payload: { item_state: { [phoneField ?? '']: other } },
    });
    expect(patch.statusCode, patch.body).toBe(200);
    expect((await getItem(namedId, itemId)).statusCode).toBe(404);
    expect(await namedContact.namedContactProfileIds(namedId)).not.toContain(itemId);
  });

  it('ends access when the profile is retired', async () => {
    expect(phoneField, 'no field with a phone value in the primary item schema').toBeDefined();
    const { owner, itemId, namedId } = await namedSetup();
    const retire = await app.inject({
      method: 'POST',
      url: `/api/v1/items/${itemId}/lifecycle`,
      headers: { ...headers(owner), 'if-match': '*' },
      payload: { action: 'retire' },
    });
    expect(retire.statusCode, retire.body).toBe(200);
    expect((await getItem(namedId, itemId)).statusCode).toBe(404);
  });

  it('gives no access to a profile with a subject birth year', async () => {
    expect(phoneField, 'no field with a phone value in the primary item schema').toBeDefined();
    const { itemId, namedId } = await namedSetup();
    await db
      .update(itemsTable)
      .set({ subject_birth_year: new Date().getUTCFullYear() - 10 })
      .where(and(eq(itemsTable.item_network, primary.network), eq(itemsTable.item_id, itemId)));
    expect((await getItem(namedId, itemId)).statusCode).toBe(404);
    expect(await namedContact.namedContactProfileIds(namedId)).not.toContain(itemId);
  });

  it('tells the person when they are added, once per new link', async () => {
    expect(phoneField, 'no field with a phone value in the primary item schema').toBeDefined();
    notifySpy.mockClear();
    const owner = await newAccount(null);
    const phone = tracked(freshPhone());
    const itemId = await createProfile(owner, phone);
    const notice = notifySpy.mock.calls.find(([n]) => n.itemId === itemId)?.[0];
    expect(notice?.contacts).toEqual([expect.objectContaining({ role: 'hiring_manager', phone })]);

    notifySpy.mockClear();
    const resave = await app.inject({
      method: 'PATCH',
      url: `/api/v1/items/${itemId}`,
      headers: { 'x-test-user': owner, 'content-type': 'application/merge-patch+json', 'if-match': '*' },
      payload: { item_state: { [phoneField ?? '']: phone } },
    });
    expect(resave.statusCode, resave.body).toBe(200);
    const again = notifySpy.mock.calls.find(([n]) => n.itemId === itemId)?.[0];
    expect(again?.contacts ?? []).toEqual([]);
  });
});
