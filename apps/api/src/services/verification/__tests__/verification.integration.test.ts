/** Profile verification against a real database: `items.verification_status` must always match the active record. */

import { deleteAccount } from '@/services/accounts/account_store';
import { seedAccount } from '@/services/accounts/__tests__/seed_account';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { and, eq, inArray } from 'drizzle-orm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { EnabledVerificationSettings } from '@dpg/schemas';
import { generateMinimalItemState, resolveBindings, type ResolvedBinding } from '../../../routes/v1/__tests__/integration_helpers';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

const hoisted = vi.hoisted(() => ({
  key: Buffer.alloc(32, 9).toString('base64'),
  settings: null as EnabledVerificationSettings | null,
}));

vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return {
    ...actual,
    verificationConfig: { ...actual.verificationConfig, hash_key: hoisted.key, did_host: 'rc.example.org' },
  };
});
vi.mock('@/feature_configs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/feature_configs')>();
  return { ...actual, getVerificationSettings: vi.fn(async () => hoisted.settings) };
});
// Keycloak is outside this suite: the realm identity is stubbed so onboarding
// reaches the database.
vi.mock('@/services/auth/participant_identity', () => ({
  createParticipantKeycloakIdentity: vi.fn(async () => ({ ok: true, created: true })),
  resetParticipantIdentityState: vi.fn(),
}));
vi.mock('../signature.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../signature.js')>();
  return { ...actual, checkSignedRecord: vi.fn(async () => ({ ok: true })) };
});

// No Keycloak here: the participant's realm identity is reported as created.
vi.mock('@/services/auth/participant_identity', () => ({
  createParticipantKeycloakIdentity: vi.fn(async () => ({ ok: true, created: true })),
  resetParticipantIdentityState: vi.fn(),
}));

const can_run = Boolean(process.env.POSTGRES_URL ?? process.env.POSTGRES_USER);
const describeIf = can_run ? describe : describe.skip;

function plainStringFields(schema: Record<string, unknown>): string[] {
  const required = Array.isArray(schema.required) ? schema.required.filter((f): f is string => typeof f === 'string') : [];
  const properties = typeof schema.properties === 'object' && schema.properties !== null ? schema.properties : {};
  return required.filter((field) => {
    const property: unknown = Object.entries(properties).find(([name]) => name === field)?.[1];
    if (typeof property !== 'object' || property === null) return false;
    const plain = Object.fromEntries(Object.entries(property));
    return plain.type === 'string' && !('enum' in plain) && !('pattern' in plain) && !('format' in plain) && !('x-show-if' in plain);
  });
}

describeIf('profile verification (real database)', () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let items: typeof import('@dpg/database').items;
  let item_verification: typeof import('@api/db/postgres/schema').item_verification;
  let consent_record: typeof import('@api/db/postgres/schema').consent_record;
  let authSchema: typeof import('../../../../db/postgres/schema/auth.js');
  let attachVerification: typeof import('../attach.js').attachVerification;
  let computeVerificationFields: typeof import('../hashing.js').computeVerificationFields;
  let promoteItemOnProfileConsent: typeof import('../../item_service.js').promoteItemOnProfileConsent;

  const listen_port = Number(process.env.API_PORT ?? 2742);
  const ts = Date.now();
  const org = {
    org_id: `org_${randomUUID()}`,
    apikey_id: `key_${randomUUID()}`,
    member_id: `mem_${randomUUID()}`,
    raw_key: `sk_signals_${randomBytes(24).toString('hex')}`,
    slug: `verif-int-${ts}`,
  };
  const ns = {
    org_id: `org_${randomUUID()}`,
    apikey_id: `key_${randomUUID()}`,
    member_id: `mem_${randomUUID()}`,
    raw_key: `sk_signals_${randomBytes(24).toString('hex')}`,
    slug: `verif-int-ns-${ts}`,
  };
  const svc_user_id = randomUUID();
  const headersFor = (o: { raw_key: string; org_id: string }) => ({ 'x-api-key': o.raw_key, 'x-acting-org-id': o.org_id, 'content-type': 'application/json' });
  const headers = headersFor(org);

  let binding: ResolvedBinding;
  let requiredField: string;
  let optionalField: string;
  let state: Record<string, unknown>;
  let userId: string;
  let itemId: string;
  const email = `verif_int_${randomUUID().slice(0, 6)}@a.test`;

  const settingsOn = (): EnabledVerificationSettings => ({
    enabled: true,
    level: 'verification',
    bulk_upload_confirmation: 'optional',
    fields: { required: [requiredField], optional: [optionalField] },
  });

  function signedRecord(profile: Record<string, unknown>) {
    const attributes = computeVerificationFields({
      state: profile,
      properties: Object.fromEntries(Object.entries(binding.schema.properties ?? {})),
      fields: settingsOn().fields,
      key: hoisted.key,
      normalisationVersion: 1,
    }).attributes;
    return {
      id: `urn:uuid:${randomUUID()}`,
      type: 'BlueDotsVerification',
      issuer: { id: `did:web:rc.example.org:${org.org_id}`, name: 'Verification test org' },
      organisationId: org.org_id,
      profileRef: itemId,
      profileType: binding.domain,
      attributes,
      issuedAt: new Date().toISOString(),
      proof: { type: 'Ed25519Signature2020', verificationMethod: `did:web:rc.example.org:${org.org_id}#key-0` },
    };
  }

  const attach = (record: Record<string, unknown>) =>
    attachVerification({ actor: 'account:test', actingOrgId: org.org_id, itemId, source: 'individual', uploadId: null, signedRecord: record });

  async function saveProfile(next: Record<string, unknown>) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers,
      payload: {
        email,
        name: 'Verification Int',
        age: 30,
        terms_accepted: true,
        privacy_accepted: true,
        channel: 'bulk',
        network: binding.network,
        domain: binding.domain,
        item_type: binding.item_type,
        item_state: next,
        item_id: itemId,
      },
    });
    expect(res.statusCode).toBe(200);
    state = next;
  }

  async function profileRow() {
    const [row] = await db
      .select({ status: items.verification_status, updatedAt: items.updated_at, updatedBy: items.updated_by, version: items.version })
      .from(items)
      .where(eq(items.item_id, itemId));
    return row;
  }

  async function recordRows() {
    return db.select().from(item_verification).where(eq(item_verification.itemId, itemId));
  }

  async function expectConsistent(expected: 'verified' | 'pending') {
    const active = (await recordRows()).filter((r) => r.recordStatus === 'active');
    expect(active.length).toBeLessThanOrEqual(1);
    expect((await profileRow())?.status).toBe(expected);
    expect(active.length === 1 ? 'verified' : 'pending').toBe(expected);
    return active[0];
  }

  beforeAll(async () => {
    db = (await import('@api/db/postgres/drizzle_config')).db;
    items = (await import('@dpg/database')).items;
    const schema = await import('@api/db/postgres/schema');
    item_verification = schema.item_verification;
    consent_record = schema.consent_record;
    authSchema = await import('../../../../db/postgres/schema/auth.js');
    attachVerification = (await import('../attach.js')).attachVerification;
    computeVerificationFields = (await import('../hashing.js')).computeVerificationFields;
    promoteItemOnProfileConsent = (await import('../../item_service.js')).promoteItemOnProfileConsent;

    binding = (await resolveBindings()).primary;
    const candidates = plainStringFields(binding.schema);
    if (candidates.length < 2) throw new Error(`need two plain required string fields in ${binding.domain} to run this suite`);
    [requiredField, optionalField] = candidates;
    hoisted.settings = settingsOn();

    const { admin_routes } = await import('../../../routes/v1/admin/admin_routes.js');
    const items_routes = (await import('../../../routes/v1/item/items_routes.js')).default;
    const network_routes = (await import('../../../routes/v1/network/network_routes.js')).default;
    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(admin_routes, { prefix: '/api/v1/admin' });
    await app.register(items_routes, { prefix: '/api/v1/items' });
    await app.register(network_routes, { prefix: '/api/v1/network' });
    await app.listen({ port: listen_port, host: '127.0.0.1' });

    const { organization, member, apikey } = authSchema;
    const now = new Date();
    await seedAccount(svc_user_id, { accountType: 'participant', email: `svc-${org.slug}@signals.local`, name: 'verif svc' });
    await db.insert(organization).values([
      { id: org.org_id, slug: org.slug, name: org.slug, type: 'aggregator', createdAt: now },
      { id: ns.org_id, slug: ns.slug, name: ns.slug, type: 'network_service', createdAt: now },
    ]);
    for (const o of [org, ns]) {
      await db.insert(member).values({ id: o.member_id, organizationId: o.org_id, userId: svc_user_id, role: 'service', createdAt: now });
      await db.insert(apikey).values({
        id: o.apikey_id,
        name: o.slug,
        key: createHash('sha256').update(o.raw_key).digest('base64url'),
        userId: svc_user_id,
        referenceId: svc_user_id,
        configId: 'default',
        start: o.raw_key.slice(0, 6),
        prefix: 'sk_signals_',
        enabled: true,
        rateLimitEnabled: false,
        createdAt: now,
        updatedAt: now,
      });
    }

    state = generateMinimalItemState(binding.schema);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers,
      payload: {
        email,
        name: 'Verification Int',
        age: 30,
        terms_accepted: true,
        privacy_accepted: true,
        channel: 'bulk',
        network: binding.network,
        domain: binding.domain,
        item_type: binding.item_type,
        item_state: state,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { user_id: string; items: Array<{ item_id: string }> };
    userId = body.user_id;
    itemId = body.items[0].item_id;
    const acceptedAt = new Date();
    await db.insert(consent_record).values([
      { level: 'user', consentCategory: 'terms', userId, network: binding.network, documentVersion: 1, source: 'login', acceptedAt },
      { level: 'user', consentCategory: 'privacy', userId, network: binding.network, documentVersion: 1, source: 'login', acceptedAt },
      { level: 'item', consentCategory: 'profile_creation', userId, itemId, network: binding.network, documentVersion: 1, source: 'profile', acceptedAt },
    ]);
    await promoteItemOnProfileConsent(db, itemId, 'account:test');
  });

  afterAll(async () => {
    const { organization, apikey } = authSchema;
    if (itemId) await db.delete(item_verification).where(eq(item_verification.itemId, itemId));
    if (userId) {
      await deleteConsentRecords(eq(consent_record.userId, userId));
      await db.delete(items).where(eq(items.created_by, userId));
      await deleteAccount(userId);
    }
    await db.delete(apikey).where(inArray(apikey.id, [org.apikey_id, ns.apikey_id]));
    await deleteAccount(svc_user_id);
    await db.delete(organization).where(inArray(organization.id, [org.org_id, ns.org_id]));
    if (app) await app.close();
  });

  it('starts pending with no record', async () => {
    await expectConsistent('pending');
  });

  it('attach verifies the profile without touching updated_at, and a repeat changes nothing', async () => {
    const before = await profileRow();
    const record = signedRecord(state);
    expect(await attach(record)).toMatchObject({ ok: true, created: true });
    const active = await expectConsistent('verified');
    expect(active).toMatchObject({ createdBy: 'account:test', updatedBy: 'account:test', version: 1 });
    const after = await profileRow();
    expect(after?.updatedAt).toEqual(before?.updatedAt);
    expect(after).toMatchObject({ updatedBy: 'account:test', version: (before?.version ?? 0) + 1 });
    expect(await attach(record)).toMatchObject({ ok: true, created: false });
    expect(await recordRows()).toHaveLength(1);
  });

  it('keeps one active record per profile', async () => {
    const [active] = await recordRows();
    await expect(
      db.insert(item_verification).values({ ...active, recordId: `urn:uuid:${randomUUID()}` })
    ).rejects.toThrow();
  });

  it('an optional field edit keeps Verified and asks for a check', async () => {
    await saveProfile({ ...state, [optionalField]: 'Changed optional value' });
    const active = await expectConsistent('verified');
    expect(active?.fieldsToCheckAgain).toEqual([optionalField]);
  });

  it('re-verifying supersedes the old record and clears the fields to check', async () => {
    const [previous] = await recordRows();
    expect(await attach(signedRecord(state))).toMatchObject({ ok: true, created: true, body: { superseded_record_id: previous?.recordId } });
    const active = await expectConsistent('verified');
    expect(active?.fieldsToCheckAgain).toEqual([]);
    expect((await recordRows()).find((r) => r.recordId === previous?.recordId)?.recordStatus).toBe('superseded');
  });

  it('a required field edit sends the profile to pending, and replaying the old record is refused', async () => {
    const [active] = (await recordRows()).filter((r) => r.recordStatus === 'active');
    await saveProfile({ ...state, [requiredField]: 'Changed required value' });
    await expectConsistent('pending');
    const invalid = (await recordRows()).find((r) => r.recordId === active?.recordId);
    expect(invalid).toMatchObject({ recordStatus: 'invalid', statusReason: 'edited', changedFields: [requiredField], version: (active?.version ?? 0) + 1 });
    expect(invalid?.updatedBy).toMatch(/^(account|service):/);
    if (!active) throw new Error('no active record before the edit');
    expect(await attach(active.signedRecord)).toMatchObject({ ok: false, status: 409, error: 'RECORD_NOT_ACTIVE', changed_fields: [requiredField] });
  });

  it('a required field edit still un-verifies after verification is switched off', async () => {
    expect(await attach(signedRecord(state))).toMatchObject({ ok: true, created: true });
    await expectConsistent('verified');
    hoisted.settings = null;
    try {
      await saveProfile({ ...state, [requiredField]: 'Changed again while off' });
      await expectConsistent('pending');
    } finally {
      hoisted.settings = settingsOn();
    }
  });

  it('retire invalidates the active record', async () => {
    expect(await attach(signedRecord(state))).toMatchObject({ ok: true, created: true });
    await expectConsistent('verified');
    const res = await app.inject({ method: 'POST', url: `/api/v1/items/${itemId}/lifecycle`, headers: headersFor(ns), payload: { action: 'retire' } });
    expect(res.statusCode).toBe(200);
    await expectConsistent('pending');
    const rows = await db
      .select({ reason: item_verification.statusReason })
      .from(item_verification)
      .where(and(eq(item_verification.itemId, itemId), inArray(item_verification.statusReason, ['retired'])));
    expect(rows).toHaveLength(1);
  });
});
