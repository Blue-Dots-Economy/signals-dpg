/** Profile verification against a real database: `items.verification_status` and `items.verified_fields` must always match the current row. */

import { deleteAccount } from '@/services/accounts/account_store';
import { seedAccount } from '@/services/accounts/__tests__/seed_account';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { eq, inArray, sql } from 'drizzle-orm';
import { readFile } from 'node:fs/promises';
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
  const COORDINATOR = randomUUID();
  const org = {
    org_id: randomUUID(),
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
  const headersFor = (o: { raw_key: string; org_id: string }) => ({ 'x-api-key': o.raw_key, 'x-acting-org-id': o.org_id, ...(o === org ? { 'x-acting-coordinator-id': COORDINATOR } : {}), 'content-type': 'application/json' });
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
      { id: ns.org_id, slug: ns.slug, name: ns.slug, type: 'network_service', createdAt: now },
    ]);
    await db.insert(member).values({ id: ns.member_id, organizationId: ns.org_id, userId: svc_user_id, role: 'service', createdAt: now });
    for (const o of [org, ns]) {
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

  async function current() {
    return (await recordRows()).find((r) => r.recordStatus === 'pending' || r.recordStatus === 'active');
  }

  async function verifiedFieldsOnItem() {
    const [row] = await db.select({ fields: items.verified_fields }).from(items).where(eq(items.item_id, itemId));
    return row?.fields;
  }

  const hashOf = (field: string, profile: Record<string, unknown> = state) =>
    computeVerificationFields({
      state: profile,
      properties: Object.fromEntries(Object.entries(binding.schema.properties ?? {})),
      fields: { required: [], optional: [field] },
      key: hoisted.key,
      normalisationVersion: 1,
    }).attributes[field]?.hash ?? '';

  const tick = (verify: string[], revoke: string[] = [], record: Record<string, unknown> | null = null) =>
    attachVerification({
      actor: 'account:test',
      actingOrgId: org.org_id, reaches: async () => 'ok',
      itemId,
      source: 'individual',
      uploadId: null,
      verify: Object.fromEntries(verify.map((f) => [f, hashOf(f)])),
      revoke,
      signedRecord: record,
    });

  it('starts pending with no row', async () => {
    await expectConsistent('pending');
    expect(await current()).toBeUndefined();
  });

  it('the expand migration fills v1 rows: a v7 id, per-field state, needs_review and the item copy', async () => {
    const migration = await readFile(new URL('../../../../drizzle/0053_item_verification_v2_backfill.sql', import.meta.url), 'utf8');
    const updates = migration.split('--> statement-breakpoint').map((part) => part.trim()).filter((part) => part.startsWith('UPDATE'));
    expect(updates).toHaveLength(3);
    const createdAt = new Date('2026-12-01T05:06:07.089Z');
    const issuedAt = new Date('2026-12-01T05:00:00.123Z');
    const v1 = { network: binding.network, domain: binding.domain, itemType: binding.item_type };
    const rollback = new Error('rollback');
    const run = db.transaction(async (tx) => {
      await tx.execute(sql`ALTER TABLE item_verification ALTER COLUMN id DROP NOT NULL, ALTER COLUMN id DROP DEFAULT`);
      await tx.execute(sql`INSERT INTO item_verification (record_id, network, domain, item_type, item_id, level, record_type, credential_service, issuer_org_id, issuer_did, issuer_name, verified_by, source, record_status, fields_to_check_again, attributes, normalisation_version, hash_key_version, signed_record, issued_at, signature_checked_at, created_at)
        VALUES ('urn:uuid:v1-active', ${v1.network}, ${v1.domain}, ${v1.itemType}, ${itemId}, 'verification', 'BlueDotsVerification', 'sunbird-rc', ${org.org_id}, 'did:x', 'x', ${org.org_id}, 'individual', 'active', ARRAY[${optionalField}]::text[],
          ${JSON.stringify({ [requiredField]: { hash: 'h1', required: true }, [optionalField]: { hash: 'h2', required: false } })}::jsonb, 1, 1, '{}'::jsonb, ${issuedAt.toISOString()}, ${issuedAt.toISOString()}, ${createdAt.toISOString()}),
          ('urn:uuid:v1-old', ${v1.network}, ${v1.domain}, ${v1.itemType}, ${itemId}, 'verification', 'BlueDotsVerification', 'sunbird-rc', ${org.org_id}, 'did:x', 'x', ${org.org_id}, 'individual', 'superseded', '{}'::text[],
          ${JSON.stringify({ [requiredField]: { hash: 'h0', required: true } })}::jsonb, 1, 1, '{}'::jsonb, ${issuedAt.toISOString()}, ${issuedAt.toISOString()}, ${createdAt.toISOString()})`);
      for (const statement of updates) await tx.execute(sql.raw(statement));
      const rows = await tx.select().from(item_verification).where(eq(item_verification.itemId, itemId));
      const active = rows.find((r) => r.recordId === 'urn:uuid:v1-active');
      const old = rows.find((r) => r.recordId === 'urn:uuid:v1-old');
      for (const row of [active, old]) {
        expect(row?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(parseInt((row?.id ?? '').replace(/-/g, '').slice(0, 12), 16)).toBe(createdAt.getTime());
      }
      expect(active?.id).not.toBe(old?.id);
      expect(active?.needsReview).toBe(true);
      expect(active?.attributes).toEqual({
        [requiredField]: { hash: 'h1', required: true, valid: true, verified_by: org.org_id, verified_at: issuedAt.toISOString() },
        [optionalField]: { hash: 'h2', required: false, valid: false, verified_by: org.org_id, verified_at: issuedAt.toISOString() },
      });
      expect(old?.attributes).toEqual({ [requiredField]: { hash: 'h0', required: true } });
      const [item] = await tx.select({ fields: items.verified_fields }).from(items).where(eq(items.item_id, itemId));
      expect(item?.fields).toEqual([requiredField]);
      throw rollback;
    });
    await expect(run).rejects.toBe(rollback);
    expect(await current()).toBeUndefined();
  });

  it('a part-way tick saves a pending row with no signature, and the item copy follows', async () => {
    expect(await tick([optionalField])).toMatchObject({ ok: true, created: true, changed: true, body: { status: 'pending', signed: false } });
    await expectConsistent('pending');
    const row = await current();
    expect(row).toMatchObject({ recordStatus: 'pending', needsReview: true, signedRecord: null, fieldsToCheckAgain: [], createdBy: 'account:test' });
    expect(row?.recordId).toBe(row?.id);
    expect(row?.attributes[optionalField]).toMatchObject({ valid: true, verified_by: org.org_id });
    expect(await verifiedFieldsOnItem()).toEqual([optionalField]);
  });

  it('finishing the required fields needs a signed record, and stores it on the same row', async () => {
    const before = await current();
    expect(await tick([requiredField])).toMatchObject({ ok: false, status: 409, error: 'DETAILS_CHANGED' });
    const profileBefore = await profileRow();
    expect(await tick([requiredField], [], signedRecord(state))).toMatchObject({ ok: true, created: false, changed: true, body: { status: 'verified', signed: true } });
    await expectConsistent('verified');
    const row = await current();
    expect(row).toMatchObject({ id: before?.id, recordStatus: 'active', needsReview: false, version: (before?.version ?? 0) + 1 });
    expect(row?.recordId).toMatch(/^urn:uuid:/);
    expect(await recordRows()).toHaveLength(1);
    expect(await verifiedFieldsOnItem()).toEqual([optionalField, requiredField].sort());
    const profileAfter = await profileRow();
    expect(profileAfter?.updatedAt).toEqual(profileBefore?.updatedAt);
    expect(profileAfter?.version).toBe((profileBefore?.version ?? 0) + 1);
  });

  it('a replay of the stored record answers 200 without a write, and a second current row is refused', async () => {
    const row = await current();
    if (!row?.signedRecord) throw new Error('no signed row');
    expect(await attachVerification({ actor: 'account:test', actingOrgId: org.org_id, reaches: async () => 'ok', itemId, source: 'individual', uploadId: null, signedRecord: row.signedRecord })).toMatchObject({ ok: true, created: false });
    expect((await current())?.version).toBe(row.version);
    await expect(db.insert(item_verification).values({ ...row, id: randomUUID(), recordId: `urn:uuid:${randomUUID()}` })).rejects.toThrow();
  });

  it('an optional field edit keeps Verified and the record, drops the tick and asks for a check', async () => {
    const signed = (await current())?.signedRecord;
    await saveProfile({ ...state, [optionalField]: 'Changed optional value' });
    await expectConsistent('verified');
    const row = await current();
    expect(row).toMatchObject({ needsReview: true, fieldsToCheckAgain: [optionalField], signedRecord: signed });
    expect(row?.attributes[optionalField]?.valid).toBe(false);
    expect(await verifiedFieldsOnItem()).toEqual([requiredField]);
  });

  it('re-ticking the edited optional field signs again on the same row', async () => {
    expect(await tick([optionalField], [], signedRecord(state))).toMatchObject({ ok: true, created: false, changed: true, body: { status: 'verified', signed: true } });
    expect(await current()).toMatchObject({ needsReview: false, fieldsToCheckAgain: [] });
    expect(await recordRows()).toHaveLength(1);
  });

  it('a required field edit sends the profile to pending and empties the record; replaying it is refused', async () => {
    const stale = (await current())?.signedRecord;
    await saveProfile({ ...state, [requiredField]: 'Changed required value' });
    await expectConsistent('pending');
    const row = await current();
    expect(row).toMatchObject({ recordStatus: 'pending', signedRecord: null, needsReview: true });
    expect(row?.attributes[requiredField]?.valid).toBe(false);
    expect(row?.attributes[optionalField]?.valid).toBe(true);
    expect(await verifiedFieldsOnItem()).toEqual([optionalField]);
    if (!stale) throw new Error('no record before the edit');
    expect(await attachVerification({ actor: 'account:test', actingOrgId: org.org_id, reaches: async () => 'ok', itemId, source: 'individual', uploadId: null, signedRecord: stale })).toMatchObject({ ok: false, status: 409, error: 'DETAILS_CHANGED' });
  });

  it('revoking a required field of a Verified profile makes it pending', async () => {
    expect(await tick([requiredField], [], signedRecord(state))).toMatchObject({ ok: true, body: { status: 'verified' } });
    expect(await tick([], [requiredField])).toMatchObject({ ok: true, created: false, changed: true, body: { status: 'pending', signed: false } });
    await expectConsistent('pending');
    expect(await current()).toMatchObject({ signedRecord: null, needsReview: true });
  });

  it('a required field edit still un-verifies after verification is switched off', async () => {
    expect(await tick([requiredField], [], signedRecord(state))).toMatchObject({ ok: true, body: { status: 'verified' } });
    hoisted.settings = null;
    try {
      await saveProfile({ ...state, [requiredField]: 'Changed again while off' });
      await expectConsistent('pending');
    } finally {
      hoisted.settings = settingsOn();
    }
  });

  it('retire removes every verification row and empties the item copy', async () => {
    expect(await tick([requiredField], [], signedRecord(state))).toMatchObject({ ok: true, body: { status: 'verified' } });
    const res = await app.inject({ method: 'POST', url: `/api/v1/items/${itemId}/lifecycle`, headers: headersFor(ns), payload: { action: 'retire' } });
    expect(res.statusCode).toBe(200);
    await expectConsistent('pending');
    expect(await recordRows()).toHaveLength(0);
    expect(await verifiedFieldsOnItem()).toEqual([]);
  });

  it('a row inserted without an id, as v1 code does after a rollback, gets a v7 id from the database', async () => {
    const recordId = `urn:uuid:${randomUUID()}`;
    await db.execute(sql`INSERT INTO item_verification (record_id, network, domain, item_type, item_id, level, record_type, credential_service, issuer_org_id, issuer_did, issuer_name, verified_by, source, record_status, attributes, normalisation_version, hash_key_version, signed_record, issued_at, signature_checked_at)
      VALUES (${recordId}, ${binding.network}, ${binding.domain}, ${binding.item_type}, ${itemId}, 'verification', 'BlueDotsVerification', 'sunbird-rc', ${org.org_id}, 'did:x', 'x', ${org.org_id}, 'individual', 'invalid', '{}'::jsonb, 1, 1, '{}'::jsonb, now(), now())`);
    const row = (await recordRows()).find((r) => r.recordId === recordId);
    expect(row?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(Math.abs(parseInt((row?.id ?? '').replace(/-/g, '').slice(0, 12), 16) - Date.now())).toBeLessThan(60_000);
    await db.delete(item_verification).where(eq(item_verification.recordId, recordId));
  });

  it('deleting the profile removes its rows through the foreign key', async () => {
    await db.insert(item_verification).values({
      recordId: `urn:uuid:${randomUUID()}`,
      id: randomUUID(),
      network: binding.network,
      domain: binding.domain,
      itemType: binding.item_type,
      itemId,
      level: 'verification',
      recordType: 'BlueDotsVerification',
      credentialService: 'sunbird-rc',
      recordStatus: 'invalid',
      attributes: {},
      normalisationVersion: 1,
      hashKeyVersion: 1,
    });
    await db.delete(items).where(eq(items.item_id, itemId));
    expect(await recordRows()).toHaveLength(0);
  });
});
