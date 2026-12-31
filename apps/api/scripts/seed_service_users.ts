/**
 * Local-dev seed for the integrating-DPG service users.
 *
 * Each service user lives inside an organization with type='network_service'
 * and owns one apikey, except aggregator-dpg, which authenticates with a
 * Keycloak token instead. Run after `pnpm db:push:api` so the auth tables exist.
 *
 * Run from repo root:  pnpm db:seed:services:api
 * Run inside apps/api: pnpm db:seed:services
 *
 * Idempotent — safe to re-run. Existing rows are reused; existing apikeys
 * are left alone. Minted keys are printed ONCE — capture them then.
 *
 * For production (k8s), the deploy-time migrate-job (in the separate
 * charts repo) applies `provision_service_users.sql` on every
 * install/upgrade, reading each raw key from its own Secret
 * (AGGREGATOR_DPG_API_KEY, RAYA_VOICE_BOT_API_KEY, ...). The cluster
 * Secrets are the source of truth there.
 */
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import dotenv from 'dotenv';

dotenv.config({ path: '../../.env' });

// Own pg pool + drizzle rather than the API's drizzle_config, which runs the
// full Zod env validation a DB-only script should not need.
const pgUrl =
  process.env.POSTGRES_URL ??
  `postgres://${process.env.POSTGRES_USER}:${process.env.POSTGRES_PASSWORD}@${process.env.POSTGRES_HOST ?? '127.0.0.1'}:${process.env.POSTGRES_PORT ?? process.env.DATABASE_PORT ?? '5432'}/${process.env.POSTGRES_DB}`;

const pool = new Pool({ connectionString: pgUrl, ssl: false });
const db = drizzle(pool, { schema });

// Loaded after dotenv: the account store pulls in the API config, which reads
// the environment at import time.
const { createAccount } = await import('../src/services/accounts/account_store.js');

const ACTOR = 'service:seed_service_users';

import * as schema from '../db/postgres/schema/index.js';
import { uuidv7 } from '../db/postgres/uuidv7.js';
import {
  organization,
  member,
  apikey,
} from '../db/postgres/schema/auth.js';

// `network_service` gives network-wide reach: acting-org reach is checked by
// org type, not by which org id is asserted (`src/middleware/acting_org.ts`).
// A principal limited to part of the network needs the `signals_acting_orgs`
// claim and `ACTING_ORG_SOURCE=claim_preferred` instead.
// `apikey: false` → org and member only (aggregator-dpg uses a Keycloak token).
// <SLUG>_ORG_ID / <SLUG>_API_KEY_HASH env vars fix the org id / the stored key
// hash (e.g. SIGNALS_SEARCH_API_KEY_HASH); random key when unset.
//
// Slugs must match `provision_service_users.sql` in the charts repo (what
// production runs); `service_account.ts` resolves a Keycloak client id against
// the slug. The voice bot's org is `raya-voice-bot` while its Keycloak client
// is `voice-dpg`: they were named independently.
const SERVICES = [
  { slug: 'aggregator-dpg', apikey: false },
  { slug: 'raya-voice-bot', apikey: true },
  { slug: 'signals-search', apikey: true },
  // Blue Dots Exchange Adapter: its key is the only one signals-search accepts
  // for sync, publish and purge (signals-search EXCHANGE_ADAPTER_USER_ID).
  { slug: 'exchange-adapter', apikey: true },
] as const;

const env_for = (slug: string, suffix: string): string | undefined =>
  process.env[`${slug.toUpperCase().replace(/-/g, '_')}_${suffix}`];

const ensure_org = async (slug: string, name: string, fixed_id?: string): Promise<string> => {
  const [existing] = await db
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.slug, slug))
    .limit(1);
  if (existing) return existing.id;
  const id = fixed_id || `org_${randomUUID()}`;
  await db.insert(organization).values({
    id,
    slug,
    name,
    type: 'network_service',
    createdAt: new Date(),
  });
  return id;
};

// A service account has no contact, so it is found again through its
// membership of the service org rather than by email.
const ensure_user = async (org_id: string, slug: string): Promise<string> => {
  const [existing] = await db
    .select({ userId: member.userId })
    .from(member)
    .where(and(eq(member.organizationId, org_id), eq(member.role, 'service')))
    .limit(1);
  if (existing) return existing.userId;
  const id = uuidv7();
  const created = await createAccount(
    {
      id,
      accountType: 'service',
      subject: id,
      name: slug,
      email: null,
      emailVerified: false,
      phone: null,
      phoneVerified: false,
      actor: ACTOR,
    },
    db,
  );
  if (!created.ok) throw new Error(`${slug}: could not create the service account (${created.code})`);
  return id;
};

const ensure_member = async (user_id: string, org_id: string): Promise<string> => {
  const [existing] = await db
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.userId, user_id), eq(member.organizationId, org_id)))
    .limit(1);
  if (existing) return existing.id;
  const id = `mem_${randomUUID()}`;
  await db.insert(member).values({
    id,
    organizationId: org_id,
    userId: user_id,
    role: 'service',
    createdAt: new Date(),
  });
  return id;
};

const KEY_PREFIX = 'sk_signals_';
// SHA-256 digest, base64url without padding — the stored `apikey.key` format.
const KEY_HASH_RE = /^[A-Za-z0-9_-]{43}$/;

const ensure_apikey = async (
  user_id: string,
  name: string,
  fixed_hash?: string,
): Promise<{ minted: boolean; raw_key: string | null }> => {
  const [existing] = await db
    .select({ id: apikey.id })
    .from(apikey)
    .where(eq(apikey.userId, user_id))
    .limit(1);
  if (existing) {
    return { minted: false, raw_key: null };
  }
  if (fixed_hash && !KEY_HASH_RE.test(fixed_hash)) {
    throw new Error(`${name}: the key hash must be SHA-256, base64url without padding`);
  }
  // A pre-agreed key arrives already hashed, so its raw value never reaches
  // this script.
  const raw_key = fixed_hash ? null : `${KEY_PREFIX}${randomBytes(24).toString('hex')}`;
  // Store the hash, never the raw key: base64url(SHA-256(key)), unpadded. Four
  // places must agree and share no code: this script,
  // `plugins/auth/verify_api_key.ts`, the automation's
  // `provision_service_users.sql`, and signals-search.
  const hashed_key = raw_key
    ? createHash('sha256').update(raw_key).digest('base64url')
    : (fixed_hash as string);
  // `key` is not unique; one raw key on two users would make the caller ambiguous.
  const [taken] = await db
    .select({ id: apikey.id })
    .from(apikey)
    .where(eq(apikey.key, hashed_key))
    .limit(1);
  if (taken) {
    throw new Error(`${name}: this api key is already seeded for another service; give each service its own key`);
  }
  const now = new Date();
  await db.insert(apikey).values({
    id: `key_${randomUUID()}`,
    name,
    key: hashed_key,
    userId: user_id,
    referenceId: user_id,
    configId: 'default',
    start: (raw_key ?? KEY_PREFIX).slice(0, 6),
    prefix: KEY_PREFIX,
    enabled: true,
    rateLimitEnabled: false,
    createdAt: now,
    updatedAt: now,
  });
  return { minted: true, raw_key };
};

const main = async () => {
  for (const svc of SERVICES) {
    const org_id = await ensure_org(
      svc.slug,
      `${svc.slug} (network service)`,
      env_for(svc.slug, 'ORG_ID'),
    );
    const user_id = await ensure_user(org_id, svc.slug);
    const member_id = await ensure_member(user_id, org_id);
    const apikey_result = svc.apikey
      ? await ensure_apikey(user_id, svc.slug, env_for(svc.slug, 'API_KEY_HASH'))
      : null;

    // Always print the IDs so operators don't need psql to find them.
    // Raw key is printed ONLY on mint — re-runs show '(existing — capture
    // from first-run logs or rotate via TRUNCATE apikey + reseed)'.
    console.log(`\n${svc.slug}:`);
    console.log(`  org_id:    ${org_id}`);
    console.log(`  user_id:   ${user_id}`);
    console.log(`  member_id: ${member_id}`);
    if (!apikey_result) {
      console.log(`  apikey:    (none)`);
    } else if (apikey_result.minted && !apikey_result.raw_key) {
      console.log(`  apikey:    (seeded from the provided key hash)`);
    } else if (apikey_result.minted) {
      console.log(`  apikey:    ${apikey_result.raw_key}`);
      console.log(`             ↑ raw key — NOT SHOWN AGAIN. Capture now.`);
    } else {
      console.log(
        `  apikey:    (existing — capture from first-run logs, or rotate via TRUNCATE apikey + reseed)`,
      );
    }
  }
  console.log('\nseed complete.');
  process.exit(0);
};

main().catch((err) => {
  console.error('seed failed:', err);
  process.exit(1);
});
