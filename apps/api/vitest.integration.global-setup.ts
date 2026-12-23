/**
 * Warms the network schema cache once per integration run, as the API does at
 * boot (app.ts): wipe it, then load the network and consent configs.
 *
 * The cache is a directory under the OS temp dir shared by every suite, and
 * getConfiguredNetworkSchemas returns it unchanged whenever it holds any
 * entry. The suites build their own Fastify apps rather than booting app.ts,
 * so without this the first suite to cache a single item schema (item
 * create/update does) leaves the consent configs out for the rest of the run,
 * and every consent version resolves to null (CONSENT_WRITE_FAILED, empty
 * consent status). A cache left by an earlier run, or by another network,
 * would be served the same way.
 *
 * It also caches each served item schema under this instance's own URL, which
 * an item update resolves; otherwise a suite that updates an item passes only
 * when an earlier suite happened to cache that URL.
 */
import './vitest.setup';

export default async function setup(): Promise<void> {
  const { clearNetworkSchemaCache, getConfiguredNetworkSchemas } = await import(
    './src/network_schema_cache'
  );
  await clearNetworkSchemaCache();
  await getConfiguredNetworkSchemas();
  const { cacheOwnItemSchemas } = await import('./src/routes/v1/__tests__/isolated_schema_cache');
  await cacheOwnItemSchemas();
}
