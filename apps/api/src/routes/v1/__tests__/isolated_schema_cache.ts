import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';

/**
 * Gives one integration file its own, fully built network schema cache.
 *
 * The cache sits under os.tmpdir(), shared by every process on the machine,
 * and only the API's boot rebuilds it. A test that reads it as it finds it
 * depends on whatever another run left there: a consent config without an
 * action fails every action create with CONSENT_WRITE_FAILED, and a missing
 * entry for an item's `item_schema_url` (this instance's own
 * `/api/v1/network/schema/...`) sends a PATCH to fetch it from a server that
 * is not running.
 *
 * Call before any dynamic import of app code (the cache directory is fixed at
 * module load), then `warm()` in `beforeAll` and `cleanup()` in `afterAll`.
 */
export function isolateSchemaCache(prefix: string): { warm: () => Promise<void>; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  process.env.TMPDIR = dir;
  return {
    warm: async () => {
      const { refreshConsumedSchemas } = await import('@/network_schema_cache');
      await refreshConsumedSchemas({ warn: console.warn } as unknown as FastifyBaseLogger);
      await cacheOwnItemSchemas();
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Caches every served item schema under its self URL, answering the fetch the
 * way the running API would: through `network_routes` on an in-process app.
 */
export async function cacheOwnItemSchemas(): Promise<void> {
  const [{ default: Fastify }, zod, { default: network_routes }, cache, { apiConfig, getCurrentApiBaseUrl }, { getNetworkConfigById }, schemas] =
    await Promise.all([
      import('fastify'),
      import('fastify-type-provider-zod'),
      import('@/routes/v1/network/network_routes'),
      import('@/network_schema_cache'),
      import('@/config'),
      import('@/network_configs'),
      import('@dpg/schemas'),
    ]);
  const app = Fastify();
  app.setValidatorCompiler(zod.validatorCompiler);
  app.setSerializerCompiler(zod.serializerCompiler);
  await app.register(network_routes, { prefix: '/api/v1/network' });
  const base = getCurrentApiBaseUrl();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.startsWith(`${base}/api/v1/network/schema/`)) return realFetch(input, init);
    const res = await app.inject({ method: 'GET', url: url.slice(base.length) });
    return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
  };
  try {
    for (const { network, domain } of apiConfig.served_domains) {
      const config = await getNetworkConfigById(network);
      for (const itemType of schemas.getDomainItemTypes(config, domain)) {
        await cache.getOrFetchSchemaByUrl({
          schemaUrl: `${base}/api/v1/network/schema/${encodeURIComponent(network)}/${encodeURIComponent(domain)}/${encodeURIComponent(itemType)}`,
          network,
          domain,
          itemType,
        });
      }
    }
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
  }
}
