/**
 * Phase 5a Task 2 — integration test for the guardian-OTP-gated
 * profile-consent routes (`POST /u18/profile-consent/issue` + `/verify`).
 *
 * Seeds a guardian (an adult account with a verified email) and a DRAFT
 * minor's profile it owns (`subject_birth_year`, #1095) with a complete
 * `item_state` (so the classifier would call it
 * `live` once profile_creation consent exists). The item is seeded via
 * `createItemInternal` (the same helper `create_item` uses) rather than a raw
 * `db.insert`, because `promoteItemOnProfileConsent` re-fetches the item's
 * schema by its `item_schema_url` — in local dev config that URL is this
 * instance's own `/api/v1/network/schema/...` endpoint, so a minimal Fastify
 * app registering only `network_routes` is stood up to serve that self-fetch
 * (mirrors `services/__tests__/promote_minor_gate.integration.test.ts`).
 *
 * Flow under test:
 *   1. POST /u18/profile-consent/issue → 200 { otpSent: true }.
 *   2. Read the OTP from the recorded send (Redis holds only its hash).
 *   3. POST /u18/profile-consent/verify with that OTP → 200
 *      { verified: true, promoted: true }; item flips to `live`; a
 *      guardian-source `profile_creation` consent_record row exists.
 *
 * The U18 guardian gate in `promoteItemOnProfileConsent` only fires when the
 * served domain is `guardian_consent_required` (network.json) — blue_dot's
 * seeker + provider domains are both gated, so this documents (rather than
 * silently passes) a skip if the locally served domain isn't gated.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm --filter api test:integration src/routes/v1/consent/__tests__/u18_profile_consent.integration.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { and, eq } from 'drizzle-orm';

// Guardian OTP send -> recorded, no real notifier. Only the code's hash is in
// Redis, so the test reads the code from the recorded send. Mocked before app import.
const { sentOtps } = vi.hoisted(() => ({ sentOtps: [] as string[] }));
vi.mock('@/utils/notificationClient', () => ({
  getNotificationClient: () => ({
    send: async (event: { variables?: { message?: string } }) => {
      if (event.variables?.message) sentOtps.push(event.variables.message);
      return { ok: true, status: 202, body: { notification_event_id: 'ne', correlation_id: 'c' } };
    },
  }),
}));

import { db } from '@api/db/postgres/drizzle_config';
import { consent_record } from '@api/db/postgres/schema';
import { setAccountAge } from '@/services/account_age';
import { items, ensureItemPartition } from '@dpg/database';
import { redis } from '@api/db/secondary/redis';
import { buildU18TestApp } from './u18_test_helpers';
import { createItemInternal } from '@/services/item_service';
import { apiConfig } from '@/config';
import { getNetworkConfigById } from '@/network_configs';
import { guardianConsentRequired } from '@/services/minor';
import {
  generateMinimalItemState,
  resolveBindings,
} from '../../__tests__/integration_helpers';

let ctx: Awaited<ReturnType<typeof buildU18TestApp>>;
let networkApp: FastifyInstance | undefined;
let itemId: string | undefined;
let preSeededItemId: string | undefined;
let servedNetwork: string;
let servedDomain: string;
let servedItemType: string;
let gated = false;

const network_listen_port = Number(process.env.API_PORT ?? 2742);

beforeAll(async () => {
  ctx = await buildU18TestApp();

  // Stand up a minimal app serving only network_routes so
  // promoteItemOnProfileConsent's self-fetch of the item schema (by
  // item_schema_url, which points at this instance's own
  // /api/v1/network/schema/... route in local dev) resolves.
  const network_routes_mod = await import('../../network/network_routes.js');
  networkApp = Fastify().withTypeProvider<ZodTypeProvider>();
  networkApp.setValidatorCompiler(validatorCompiler);
  networkApp.setSerializerCompiler(serializerCompiler);
  await networkApp.register(network_routes_mod.default, { prefix: '/api/v1/network' });
  try {
    await networkApp.listen({ port: network_listen_port, host: '127.0.0.1' });
  } catch (err: unknown) {
    const e = err as { code?: string };
    if (e?.code === 'EADDRINUSE') {
      throw new Error(
        `u18_profile_consent integration test requires port ${network_listen_port} to be free ` +
          `(set API_PORT). Is the dev server already running?`,
      );
    }
    throw err;
  }
});

afterAll(async () => {
  await db.delete(consent_record).where(eq(consent_record.userId, ctx.userId));
  if (itemId && servedNetwork && servedDomain && servedItemType) {
    await db
      .delete(items)
      .where(
        and(
          eq(items.item_network, servedNetwork),
          eq(items.item_domain, servedDomain),
          eq(items.item_type, servedItemType),
          eq(items.item_id, itemId),
        ),
      );
  }
  if (itemId) {
    await redis.del(`guardian_otp:code:${ctx.userId}:profile:${itemId}`);
    await redis.del(`guardian_otp:rl:${ctx.userId}:profile:${itemId}`);
    await redis.del(`guardian_otp:vrl:${ctx.userId}:profile:${itemId}`);
  }
  if (preSeededItemId && servedNetwork && servedDomain && servedItemType) {
    await db
      .delete(items)
      .where(
        and(
          eq(items.item_network, servedNetwork),
          eq(items.item_domain, servedDomain),
          eq(items.item_type, servedItemType),
          eq(items.item_id, preSeededItemId),
        ),
      );
    await redis.del(`guardian_otp:code:${ctx.userId}:profile:${preSeededItemId}`);
    await redis.del(`guardian_otp:rl:${ctx.userId}:profile:${preSeededItemId}`);
    await redis.del(`guardian_otp:vrl:${ctx.userId}:profile:${preSeededItemId}`);
  }
  await ctx.close();
  if (networkApp) await networkApp.close();
});

describe('U18 profile-consent issue/verify (integration)', () => {
  it("sets up a guardian account + a draft, complete minor's profile it owns", async () => {
    if (apiConfig.served_domains.length === 0) {
      throw new Error(
        'u18_profile_consent integration suite requires SERVED_DOMAINS to have at least one entry',
      );
    }

    const bindings = await resolveBindings();
    servedNetwork = bindings.primary.network;
    servedDomain = bindings.primary.domain;
    servedItemType = bindings.primary.item_type;

    const networkConfig = await getNetworkConfigById(servedNetwork);
    gated = guardianConsentRequired(networkConfig, servedDomain);
    if (!gated) {
      // eslint-disable-next-line no-console
      console.warn(
        `u18_profile_consent: served domain "${servedDomain}" on network "${servedNetwork}" ` +
          'is not guardian_consent_required — the U18 profile-consent gate cannot be exercised here. ' +
          'Run with SERVED_DOMAINS including a gated seeker/provider domain.',
      );
      expect(true).toBe(true);
      return;
    }

    // The caller is the guardian: an adult whose own verified email gets the OTP.
    await setAccountAge(ctx.userId, 40);

    // Draft minor's profile owned by the guardian, with a complete item_state
    // (so the classifier would call it `live` once consent exists).
    await ensureItemPartition(db, servedNetwork, servedDomain);
    const item_state = generateMinimalItemState(bindings.primary.schema);
    const created = await createItemInternal(db, {
      item_network: servedNetwork,
      item_domain: servedDomain,
      item_type: servedItemType,
      item_state,
      created_by: ctx.userId,
      subject_birth_year: new Date().getUTCFullYear() - 14,
      actor: `account:${ctx.userId}`,
    });
    itemId = created.itemId;

    const [seeded] = await db
      .select({ lifecycle_status: items.lifecycle_status })
      .from(items)
      .where(eq(items.item_id, itemId));
    expect(seeded.lifecycle_status).toBe('draft');
  });

  it('issue → 200 { otpSent: true }', async () => {
    if (!gated || !itemId) return;

    const res = await ctx.app.inject({
      method: 'POST', url: '/api/v1/consent/u18/profile-consent/issue',
      headers: { 'x-api-key': ctx.rawKey },
      payload: {
        network: servedNetwork, item_domain: servedDomain, item_type: servedItemType, item_id: itemId,
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ otpSent: true });
  });

  it('verify with the correct OTP → 200 { verified: true, promoted: true }, item goes live, guardian profile_creation row recorded', async () => {
    if (!gated || !itemId) return;

    const otp = sentOtps.at(-1);
    expect(otp).toMatch(/^\d{6}$/);

    const res = await ctx.app.inject({
      method: 'POST', url: '/api/v1/consent/u18/profile-consent/verify',
      headers: { 'x-api-key': ctx.rawKey },
      payload: {
        network: servedNetwork, item_domain: servedDomain, item_type: servedItemType, item_id: itemId, otp,
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ verified: true, promoted: true });

    const [afterVerify] = await db
      .select({ lifecycle_status: items.lifecycle_status })
      .from(items)
      .where(eq(items.item_id, itemId));
    expect(afterVerify.lifecycle_status).toBe('live');

    const [guardianRow] = await db
      .select()
      .from(consent_record)
      .where(
        and(
          eq(consent_record.userId, ctx.userId),
          eq(consent_record.itemId, itemId),
          eq(consent_record.level, 'item'),
          eq(consent_record.consentCategory, 'profile_creation'),
          eq(consent_record.source, 'guardian'),
        ),
      );
    expect(guardianRow).toBeDefined();

    // The guardian's U18 documents are recorded on the item, not the user.
    const documents = await db
      .select({ category: consent_record.consentCategory, source: consent_record.source })
      .from(consent_record)
      .where(and(eq(consent_record.itemId, itemId), eq(consent_record.level, 'item')));
    expect(documents.map((d) => `${d.category}:${d.source}`).sort()).toEqual([
      'guardian_declaration:guardian',
      'privacy:guardian',
      'profile_creation:guardian',
      'terms:guardian',
    ]);
  });

  it('rejects a wrong OTP with 400', async () => {
    if (!gated || !itemId) return;

    // Nonce was consumed by the previous (successful) verify → no valid code.
    const res = await ctx.app.inject({
      method: 'POST', url: '/api/v1/consent/u18/profile-consent/verify',
      headers: { 'x-api-key': ctx.rawKey },
      payload: {
        network: servedNetwork, item_domain: servedDomain, item_type: servedItemType, item_id: itemId, otp: '000000',
      },
    });
    expect(res.statusCode).toBe(400);
  });

  // A `source='profile'` row already on the item (the guardian's own
  // self-consent on create) must not stop the guardian row being written:
  // the go-live gate needs `source='guardian'`.
  it('verify records the guardian row beside a pre-existing source=profile row and promotes', async () => {
    if (!gated) return;

    await ensureItemPartition(db, servedNetwork, servedDomain);
    const item_state = generateMinimalItemState((await resolveBindings()).primary.schema);
    const created = await createItemInternal(db, {
      item_network: servedNetwork,
      item_domain: servedDomain,
      item_type: servedItemType,
      item_state,
      created_by: ctx.userId,
      subject_birth_year: new Date().getUTCFullYear() - 14,
      actor: `account:${ctx.userId}`,
    });
    preSeededItemId = created.itemId;

    // Simulate a minor self-create (or the adult /profile-accept path) having
    // already recorded a `source='profile'` profile_creation row for this item.
    await db.insert(consent_record).values({
      level: 'item', consentCategory: 'profile_creation', userId: ctx.userId, itemId: preSeededItemId,
      network: servedNetwork, brand: null, documentVersion: 1,
      source: 'profile', acceptedAt: new Date(), metadata: { variant: 'self' },
    });

    const issueRes = await ctx.app.inject({
      method: 'POST', url: '/api/v1/consent/u18/profile-consent/issue',
      headers: { 'x-api-key': ctx.rawKey },
      payload: {
        network: servedNetwork, item_domain: servedDomain, item_type: servedItemType, item_id: preSeededItemId,
      },
    });
    expect(issueRes.statusCode).toBe(200);
    expect(issueRes.json()).toMatchObject({ otpSent: true });

    const otp = sentOtps.at(-1);
    expect(otp).toMatch(/^\d{6}$/);

    const verifyRes = await ctx.app.inject({
      method: 'POST', url: '/api/v1/consent/u18/profile-consent/verify',
      headers: { 'x-api-key': ctx.rawKey },
      payload: {
        network: servedNetwork, item_domain: servedDomain, item_type: servedItemType, item_id: preSeededItemId, otp,
      },
    });
    expect(verifyRes.statusCode).toBe(200);
    expect(verifyRes.json()).toEqual({ verified: true, promoted: true });

    const [afterVerify] = await db
      .select({ lifecycle_status: items.lifecycle_status })
      .from(items)
      .where(eq(items.item_id, preSeededItemId));
    expect(afterVerify.lifecycle_status).toBe('live');

    const profileCreationRows = await db
      .select()
      .from(consent_record)
      .where(
        and(
          eq(consent_record.userId, ctx.userId),
          eq(consent_record.itemId, preSeededItemId),
          eq(consent_record.level, 'item'),
          eq(consent_record.consentCategory, 'profile_creation'),
        ),
      );
    expect(profileCreationRows.map((r) => r.source).sort()).toEqual(['guardian', 'profile']);
  });
});
