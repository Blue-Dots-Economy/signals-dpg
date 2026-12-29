/**
 * #1047 — named-contact links kept in step by every item write path against
 * Postgres: item create (route and the /admin/participant create helper),
 * update, retire and hard delete, plus `ownersShareContact`.
 *
 * The suite adds `named_contacts` to the served primary domain by wrapping
 * `getNetworkConfigById`, using the first schema field whose generated value is
 * a phone. The /admin/participant route suites need a `blue_dot` config, so
 * that path is covered through `create_profile_item`, the helper it calls.
 *
 *   pnpm --filter api test:integration src/services/items/__tests__/profile_contacts_wiring.integration.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyBaseLogger, type FastifyRequest } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { eq, inArray, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { phoneLookupHash } from '@dpg/auth';
import {
  generateMinimalItemState,
  resolveBindings,
  type ResolvedBinding,
} from '../../../routes/v1/__tests__/integration_helpers';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

const { named, syncSpy } = vi.hoisted(() => ({
  named: { domain: null as string | null, field: null as string | null },
  syncSpy: vi.fn(),
}));

vi.mock('@/utils/notificationClient', () => ({
  getNotificationClient: () => undefined,
}));

// Auth is stubbed: a header names the signed-in owner, so the item routes see
// an owner session without Keycloak. The links are what this suite checks.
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

vi.mock('../profile_contacts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../profile_contacts')>();
  syncSpy.mockImplementation(real.syncProfileContacts);
  return { ...real, syncProfileContacts: syncSpy };
});

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;
const PHONE = /^\+[1-9][0-9]{9,14}$/;

let seq = 0;
const freshPhone = (): string => {
  seq += 1;
  return `+9198${String(Date.now() % 1_000_000).padStart(6, '0')}${String(seq).padStart(2, '0')}`;
};

describeIf('named-contact links on every item write (integration)', () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let schema: typeof import('@api/db/postgres/schema');
  let itemsTable: typeof import('@dpg/database').items;
  let itemService: typeof import('../../item_service.js');
  let profileItem: typeof import('../../../lib/profile_item.js');
  let accountStore: typeof import('../../accounts/account_store.js');
  let primary: ResolvedBinding;
  let phoneField: string | undefined;

  const listen_port = Number(process.env.API_PORT ?? 2742);
  const owners: string[] = [];
  const phones: string[] = [];

  beforeAll(async () => {
    db = (await import('@api/db/postgres/drizzle_config')).db;
    schema = await import('@api/db/postgres/schema');
    const database_pkg = await import('@dpg/database');
    itemsTable = database_pkg.items;
    itemService = await import('../../item_service.js');
    profileItem = await import('../../../lib/profile_item.js');
    accountStore = await import('../../accounts/account_store.js');
    primary = (await resolveBindings()).primary;
    await database_pkg.ensureItemPartition(db, primary.network, primary.domain);
    const minimal = generateMinimalItemState(primary.schema);
    phoneField = Object.keys(minimal).find((k) => typeof minimal[k] === 'string' && PHONE.test(String(minimal[k])));
    named.domain = primary.domain;
    named.field = phoneField ?? null;

    const items_routes_mod = await import('../../../routes/v1/item/items_routes.js');
    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(items_routes_mod.default, { prefix: '/api/v1/items' });
    // Schemas resolve through the instance URL, which points at this port.
    await app.listen({ port: listen_port, host: '127.0.0.1' });
  });

  afterAll(async () => {
    try {
      if (owners.length > 0) {
        await deleteConsentRecords(inArray(schema.consent_record.userId, owners));
        await db.delete(itemsTable).where(inArray(itemsTable.created_by, owners));
        await Promise.all(owners.map((id) => accountStore.deleteAccount(id)));
      }
      if (phones.length > 0) {
        await db.delete(schema.contact).where(inArray(schema.contact.phoneHash, phones.map((p) => phoneLookupHash(p))));
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('profile contacts wiring cleanup failed:', err);
    }
    if (app) await app.close();
  });

  beforeEach(() => {
    named.domain = primary.domain;
    syncSpy.mockClear();
  });

  /** An adult participant (email only); `key` is the stubbed auth header value. */
  async function newCaller(): Promise<{ id: string; key: string }> {
    const id = randomUUID();
    const result = await accountStore.createAccount({
      id,
      accountType: 'participant',
      subject: `sub-${id}`,
      name: 'Wiring Owner',
      email: `pc-wiring-${id.slice(0, 8)}@signals.local`,
      emailVerified: true,
      phone: null,
      phoneVerified: false,
      actor: 'service:integration-test',
      account: { age: 30 },
    });
    if (!result.ok) throw new Error(`seed failed: ${result.code}`);
    owners.push(id);
    return { id, key: id };
  }

  const stateWith = (phone: string): Record<string, unknown> => ({
    ...generateMinimalItemState(primary.schema),
    [phoneField ?? '']: phone,
  });
  const tracked = (phone: string): string => {
    phones.push(phone);
    return phone;
  };

  const headers = (key: string) => ({ 'x-test-user': key, 'content-type': 'application/json' });
  const patchHeaders = (key: string) => ({
    'x-test-user': key,
    'content-type': 'application/merge-patch+json',
    'if-match': '"1"',
  });

  const createViaRoute = async (key: string, phone: string): Promise<string> => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/items',
      headers: headers(key),
      payload: { item_network: primary.network, item_domain: primary.domain, item_type: primary.item_type, item_state: stateWith(phone), consent: { category: 'profile_creation', version: 1 } },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { item_id: string }).item_id;
  };

  const linksOf = (itemId: string) =>
    db
      .select({ contactId: schema.profile_contact.contactId, role: schema.profile_contact.role })
      .from(schema.profile_contact)
      .where(eq(schema.profile_contact.itemId, itemId));

  const contactIdOf = async (phone: string): Promise<string | null> => {
    const [row] = await db
      .select({ id: schema.contact.id })
      .from(schema.contact)
      .where(eq(schema.contact.phoneHash, phoneLookupHash(phone)));
    return row?.id ?? null;
  };

  const expectLinkedTo = async (itemId: string, phone: string) => {
    const contactId = await contactIdOf(phone);
    expect(contactId).not.toBeNull();
    expect(await linksOf(itemId)).toEqual([{ contactId, role: 'hiring_manager' }]);
  };

  it('needs a phone field in the served schema', () => {
    expect(phoneField, 'no field with a phone value in the primary item schema').toBeDefined();
  });

  it('the create route links the named phone', async () => {
    const { key } = await newCaller();
    const phone = tracked(freshPhone());
    const itemId = await createViaRoute(key, phone);
    await expectLinkedTo(itemId, phone);
  });

  it('the /admin/participant create helper links the named phone', async () => {
    const { id } = await newCaller();
    const phone = tracked(freshPhone());
    const { item_id } = await db.transaction((tx) =>
      profileItem.create_profile_item({
        tx,
        user_id: id,
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        payload: stateWith(phone),
        actor: 'service:integration-test',
      }),
    );
    await expectLinkedTo(item_id, phone);
  });

  it('an update changing the phone moves the link and deletes the orphaned contact', async () => {
    const { key } = await newCaller();
    const first = tracked(freshPhone());
    const second = tracked(freshPhone());
    const itemId = await createViaRoute(key, first);
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/items/${itemId}`,
      headers: patchHeaders(key),
      payload: { item_state: { [phoneField ?? '']: second } },
    });
    expect(res.statusCode).toBe(200);
    await expectLinkedTo(itemId, second);
    expect(await contactIdOf(first)).toBeNull();
  });

  it('an update that touches no named field does not sync', async () => {
    const { key } = await newCaller();
    const phone = tracked(freshPhone());
    const itemId = await createViaRoute(key, phone);
    const other = Object.keys(generateMinimalItemState(primary.schema)).find(
      (k) => k !== phoneField && typeof generateMinimalItemState(primary.schema)[k] === 'string',
    );
    syncSpy.mockClear();
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/items/${itemId}`,
      headers: patchHeaders(key),
      payload: { item_state: { [other ?? '']: generateMinimalItemState(primary.schema)[other ?? ''] } },
    });
    expect(res.statusCode).toBe(200);
    expect(syncSpy).not.toHaveBeenCalled();
    await expectLinkedTo(itemId, phone);
  });

  it('a domain without named_contacts writes no links', async () => {
    named.domain = null;
    const { key } = await newCaller();
    const phone = tracked(freshPhone());
    const itemId = await createViaRoute(key, phone);
    expect(syncSpy).not.toHaveBeenCalled();
    expect(await linksOf(itemId)).toEqual([]);
    expect(await contactIdOf(phone)).toBeNull();
  });

  it('the named person gets the messages about the profile, except on a minor\'s profile', async () => {
    const { resolveProfileContacts } = await import('@/notifications/resolve_owner');
    const { key } = await newCaller();
    const phone = tracked(freshPhone());
    const itemId = await createViaRoute(key, phone);
    expect(await resolveProfileContacts(itemId)).toEqual([{ contactId: await contactIdOf(phone), phone }]);

    await db.update(itemsTable).set({ subject_birth_year: 2012 }).where(eq(itemsTable.item_id, itemId));
    expect(await resolveProfileContacts(itemId)).toEqual([]);
  });

  it('a profile that names nobody has no one but its owner to tell', async () => {
    const { resolveProfileContacts } = await import('@/notifications/resolve_owner');
    named.domain = null;
    const { key } = await newCaller();
    const itemId = await createViaRoute(key, tracked(freshPhone()));
    expect(await resolveProfileContacts(itemId)).toEqual([]);
  });

  it('retire removes the links and the orphaned contact', async () => {
    const { key } = await newCaller();
    const phone = tracked(freshPhone());
    const itemId = await createViaRoute(key, phone);
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/items/${itemId}/lifecycle`,
      headers: headers(key),
      payload: { action: 'retire' },
    });
    expect(res.statusCode).toBe(200);
    expect(await linksOf(itemId)).toEqual([]);
    expect(await contactIdOf(phone)).toBeNull();
  });

  it('hard delete removes the links and the orphaned contact', async () => {
    const { key } = await newCaller();
    const phone = tracked(freshPhone());
    const itemId = await createViaRoute(key, phone);
    // DELETE /items/{item_id} removes drafts only.
    await db.update(itemsTable).set({ lifecycle_status: 'draft' }).where(eq(itemsTable.item_id, itemId));
    const res = await app.inject({ method: 'DELETE', url: `/api/v1/items/${itemId}`, headers: { 'x-test-user': key, 'if-match': '"1"' } });
    expect(res.statusCode, res.body).toBe(204);
    expect(await linksOf(itemId)).toEqual([]);
    expect(await contactIdOf(phone)).toBeNull();
  });

  it('logs skipped values as a warning without the values', async () => {
    const { id } = await newCaller();
    const phone = tracked(freshPhone());
    const warn = vi.fn();
    const log = { warn, error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;
    syncSpy.mockResolvedValueOnce({ added: 0, removed: 0, orphansDeleted: 0, skipped: 1, addedLinks: [], mismatchedRoles: [] });
    await db.transaction((tx) =>
      itemService.createItemInternal(tx, {
        item_network: primary.network,
        item_domain: primary.domain,
        item_type: primary.item_type,
        item_state: stateWith(phone),
        created_by: id,
        actor: `account:${id}`,
        log,
      }),
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain(phone.slice(3));
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ skipped: 1 });
  });

  describe('ownersShareContact', () => {
    const contactOfAccount = async (id: string) =>
      (await db.select({ c: schema.users.contactId }).from(schema.users).where(eq(schema.users.id, id)))[0]?.c ?? null;

    it('is true for a participant and a service account on one contact, false otherwise', async () => {
      const a = await newCaller();
      const b = await newCaller();
      const svc = randomUUID();
      const created = await accountStore.createAccount({
        id: svc,
        accountType: 'service',
        subject: `sub-${svc}`,
        name: null,
        email: null,
        emailVerified: false,
        phone: null,
        phoneVerified: false,
        actor: 'service:integration-test',
      });
      if (!created.ok) throw new Error('service seed failed');
      owners.push(svc);

      expect(await accountStore.ownersShareContact(db, a.id, svc)).toBe(false);
      await db.execute(sql`UPDATE users SET contact_id = ${await contactOfAccount(a.id)} WHERE id = ${svc}`);
      expect(await accountStore.ownersShareContact(db, a.id, svc)).toBe(true);
      expect(await accountStore.ownersShareContact(db, svc, a.id)).toBe(true);
      expect(await accountStore.ownersShareContact(db, a.id, b.id)).toBe(false);
      await db.execute(sql`UPDATE users SET contact_id = NULL WHERE id = ${svc}`);
    });
  });
});
