/**
 * #1240 — a person newly named on a profile gets an account they can sign in
 * with, against Postgres: created on the named contact through the item
 * create route, with no consent, whatever the self sign-up mode; no second
 * account; nothing left behind when the Keycloak identity cannot be created;
 * nothing for a minor's profile. Keycloak is replaced by a fake.
 *
 *   pnpm --filter api test:integration src/services/items/__tests__/named_contact_accounts.integration.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyBaseLogger, type FastifyRequest } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { eq, inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { phoneLookupHash } from '@dpg/auth';
import {
  generateMinimalItemState,
  resolveBindings,
  type ResolvedBinding,
} from '../../../routes/v1/__tests__/integration_helpers';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

const { named, createIdentity } = vi.hoisted(() => ({
  named: { domain: null as string | null, field: null as string | null, emailField: null as string | null },
  createIdentity: vi.fn(),
}));

vi.mock('@/utils/notificationClient', () => ({
  getNotificationClient: () => undefined,
}));

vi.mock('@api/plugins/auth/auth_middleware', () => {
  const stub = async (request: FastifyRequest) => {
    const id = request.headers['x-test-user'];
    if (typeof id === 'string') Object.assign(request, { user: { id, email: `${id}@example.test`, name: 'T', role: 'user' } });
  };
  return { auth_middleware: stub, auth_middleware_if_enabled: stub };
});
vi.mock('@/middleware/acting_org_optional', () => ({ acting_org_preHandler_optional: async () => undefined }));

vi.mock('@/services/auth/participant_identity', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/services/auth/participant_identity')>();
  return { ...real, createParticipantKeycloakIdentity: createIdentity };
});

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
          d.id === named.domain
            ? {
                ...d,
                named_contacts: [
                  {
                    role: 'hiring_manager',
                    phone: named.field ?? '',
                    ...(named.emailField === null ? {} : { email: named.emailField }),
                  },
                ],
              }
            : d,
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

describeIf('named-contact accounts (integration)', () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let schema: typeof import('@api/db/postgres/schema');
  let itemsTable: typeof import('@dpg/database').items;
  let itemService: typeof import('../../item_service.js');
  let accountStore: typeof import('../../accounts/account_store.js');
  let namedAccounts: typeof import('../named_contact_accounts.js');
  let authConfig: typeof import('@/config').authConfig;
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
    accountStore = await import('../../accounts/account_store.js');
    namedAccounts = await import('../named_contact_accounts.js');
    authConfig = (await import('@/config')).authConfig;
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
    await app.listen({ port: listen_port, host: '127.0.0.1' });
  });

  afterAll(async () => {
    try {
      const contactIds = (
        await db
          .select({ id: schema.contact.id })
          .from(schema.contact)
          .where(inArray(schema.contact.phoneHash, phones.length > 0 ? phones.map((p) => phoneLookupHash(p)) : ['-']))
      ).map((r) => r.id);
      const named_accounts =
        contactIds.length > 0
          ? (await db.select({ id: schema.users.id }).from(schema.users).where(inArray(schema.users.contactId, contactIds))).map(
              (r) => r.id,
            )
          : [];
      const all = [...new Set([...owners, ...named_accounts])];
      if (all.length > 0) {
        await deleteConsentRecords(inArray(schema.consent_record.userId, all));
        await db.delete(itemsTable).where(inArray(itemsTable.created_by, all));
        await Promise.all(all.map((id) => accountStore.deleteAccount(id)));
      }
      if (contactIds.length > 0) await db.delete(schema.contact).where(inArray(schema.contact.id, contactIds));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('named contact accounts cleanup failed:', err);
    }
    if (app) await app.close();
  });

  beforeEach(() => {
    named.emailField = null;
    createIdentity.mockReset();
    createIdentity.mockResolvedValue({ ok: true, created: true });
  });

  async function newOwner(): Promise<string> {
    const id = randomUUID();
    const result = await accountStore.createAccount({
      id,
      accountType: 'participant',
      subject: id,
      name: 'Named Owner',
      email: `nca-${id.slice(0, 8)}@signals.local`,
      emailVerified: true,
      phone: null,
      phoneVerified: false,
      actor: 'service:integration-test',
      account: { age: 30 },
    });
    if (!result.ok) throw new Error(`seed failed: ${result.code}`);
    owners.push(id);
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

  const createViaRoute = async (owner: string, phone: string): Promise<string> => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/items',
      headers: { 'x-test-user': owner, 'content-type': 'application/json' },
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
  };

  const contactOf = async (phone: string) => {
    const [row] = await db
      .select({ id: schema.contact.id })
      .from(schema.contact)
      .where(eq(schema.contact.phoneHash, phoneLookupHash(phone)));
    return row?.id ?? null;
  };
  const accountsOn = (contactId: string) =>
    db.select().from(schema.users).where(eq(schema.users.contactId, contactId));

  it('needs a phone field in the served schema', () => {
    expect(phoneField, 'no field with a phone value in the primary item schema').toBeDefined();
  });

  it('naming a new phone creates a sign-in-ready account on that contact, with no consent', async () => {
    const owner = await newOwner();
    const phone = tracked(freshPhone());
    const itemId = await createViaRoute(owner, phone);

    const contactId = await contactOf(phone);
    expect(contactId).not.toBeNull();
    const accounts = await accountsOn(contactId ?? '');
    expect(accounts).toHaveLength(1);
    const account = accounts[0];
    expect(account).toMatchObject({
      accountType: 'participant',
      onboardedVia: 'named_contact',
      onboardedByDefault: false,
      domains: [primary.domain],
      createdBy: `account:${owner}`,
    });
    const [item] = await db
      .select({ custodian: itemsTable.custodian_org_id })
      .from(itemsTable)
      .where(eq(itemsTable.item_id, itemId));
    expect(account?.onboardedByOrgId).toBe(item?.custodian ?? null);

    // The Keycloak sub is the account id, and a sign-in identity row exists for it.
    expect(createIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ userId: account?.id, phoneNumber: phone, email: null }),
    );
    const identities = await db
      .select({ subject: schema.user_identities.subject })
      .from(schema.user_identities)
      .where(eq(schema.user_identities.userId, account?.id ?? ''));
    expect(identities).toEqual([{ subject: account?.id }]);

    // No consent: the person meets the terms at their first sign-in.
    const consent = await db
      .select({ id: schema.consent_record.id })
      .from(schema.consent_record)
      .where(eq(schema.consent_record.userId, account?.id ?? ''));
    expect(consent).toEqual([]);

    // Its own sign-in is a sign-in to an existing account (no self sign-up step).
    expect(await accountStore.findAccountByPhone(phone)).toMatchObject({ id: account?.id });
    // The account has no profile of its own.
    const own = await db.select({ id: itemsTable.item_id }).from(itemsTable).where(eq(itemsTable.created_by, account?.id ?? ''));
    expect(own).toEqual([]);
  });

  it('creates the account with self sign-up gated too', async () => {
    const before = authConfig.allow_self_signup;
    authConfig.allow_self_signup = false;
    try {
      const owner = await newOwner();
      const phone = tracked(freshPhone());
      await createViaRoute(owner, phone);
      expect(await accountsOn((await contactOf(phone)) ?? '')).toHaveLength(1);
    } finally {
      authConfig.allow_self_signup = before;
    }
  });

  it('a contact that already has an account gets the link only', async () => {
    const owner = await newOwner();
    const phone = tracked(freshPhone());
    const existing = randomUUID();
    const seeded = await accountStore.createAccount({
      id: existing,
      accountType: 'participant',
      subject: existing,
      name: 'Existing',
      email: null,
      emailVerified: false,
      phone,
      phoneVerified: true,
      actor: 'service:integration-test',
    });
    expect(seeded.ok).toBe(true);
    owners.push(existing);

    await createViaRoute(owner, phone);
    const accounts = await accountsOn((await contactOf(phone)) ?? '');
    expect(accounts.map((a) => a.id)).toEqual([existing]);
    expect(createIdentity).not.toHaveBeenCalled();
  });

  it('reports a role whose phone and email belong to two accounts, on create and edit, and gives no access', async () => {
    const [phoneAccount, emailAccount] = [randomUUID(), randomUUID()];
    const phone = tracked(freshPhone());
    const email = `nca-mm-${emailAccount.slice(0, 8)}@signals.local`;
    for (const [id, values] of [
      [phoneAccount, { phone, email: null }],
      [emailAccount, { phone: null, email }],
    ] as const) {
      const seeded = await accountStore.createAccount({
        id,
        accountType: 'participant',
        subject: id,
        name: 'Two People',
        email: values.email,
        emailVerified: values.email !== null,
        phone: values.phone,
        phoneVerified: values.phone !== null,
        actor: 'service:integration-test',
      });
      expect(seeded.ok).toBe(true);
      owners.push(id);
    }
    // Any plain text field of the served schema can stand in for the email one.
    const properties = (primary.schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const emailField =
      Object.keys(properties).find((key) => {
        const field = properties[key] ?? {};
        const constrained = ['enum', 'pattern', 'format', 'maxLength', 'const'].some((k) => k in field);
        return key !== phoneField && field.type === 'string' && !constrained;
      }) ?? '';
    expect(emailField, 'no plain text field in the primary item schema').not.toBe('');
    named.emailField = emailField;
    const owner = await newOwner();
    const headers = { 'x-test-user': owner };
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/items',
      headers,
      payload: {
        item_network: primary.network,
        item_domain: primary.domain,
        item_type: primary.item_type,
        item_state: { ...stateWith(phone), [emailField]: email },
        consent: { category: 'profile_creation', version: 1 },
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ contacts_to_check: ['hiring_manager'] });
    const edited = await app.inject({
      method: 'PATCH',
      url: `/api/v1/items/${(created.json() as { item_id: string }).item_id}`,
      headers: { ...headers, 'if-match': '*', 'content-type': 'application/merge-patch+json' },
      payload: JSON.stringify({ item_state: { [emailField]: email } }),
    });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json()).toMatchObject({ contacts_to_check: ['hiring_manager'] });
    expect(createIdentity).not.toHaveBeenCalled();
  });

  it('a Keycloak failure keeps the profile write and leaves no account to block a later sign-up', async () => {
    createIdentity.mockResolvedValue({ ok: false, code: 'IDENTITY_CONFLICT', message: 'taken' });
    const owner = await newOwner();
    const phone = tracked(freshPhone());
    const itemId = await createViaRoute(owner, phone);

    const contactId = await contactOf(phone);
    expect(contactId).not.toBeNull();
    expect(await accountsOn(contactId ?? '')).toEqual([]);
    const links = await db
      .select({ contactId: schema.profile_contact.contactId })
      .from(schema.profile_contact)
      .where(eq(schema.profile_contact.itemId, itemId));
    expect(links).toEqual([{ contactId }]);

    // A later sign-up on the same phone is not refused.
    const later = randomUUID();
    const signup = await accountStore.createAccount({
      id: later,
      accountType: 'participant',
      subject: later,
      name: 'Later',
      email: null,
      emailVerified: false,
      phone,
      phoneVerified: true,
      actor: 'service:integration-test',
    });
    owners.push(later);
    expect(signup).toEqual({ ok: true, id: later });
  });

  it('a minor profile gets no account', async () => {
    const owner = await newOwner();
    const phone = tracked(freshPhone());
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;
    const created = await db.transaction((tx) =>
      itemService.createItemInternal(tx, {
        item_network: primary.network,
        item_domain: primary.domain,
        item_type: primary.item_type,
        item_state: stateWith(phone),
        created_by: owner,
        actor: `account:${owner}`,
        log,
      }),
    );
    await db.update(itemsTable).set({ subject_birth_year: 2014 }).where(eq(itemsTable.item_id, created.itemId));
    await namedAccounts.createNamedContactAccounts(
      { itemId: created.itemId, network: primary.network, domain: primary.domain, contacts: created.contactsAdded },
      log,
    );
    expect(created.contactsAdded).toHaveLength(1);
    expect(await accountsOn((await contactOf(phone)) ?? '')).toEqual([]);
    expect(createIdentity).not.toHaveBeenCalled();
  });
});
