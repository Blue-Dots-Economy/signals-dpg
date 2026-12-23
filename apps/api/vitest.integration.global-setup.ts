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
 */
import './vitest.setup';

export default async function setup(): Promise<void> {
  const { clearNetworkSchemaCache, getConfiguredNetworkSchemas } = await import(
    './src/network_schema_cache'
  );
  await clearNetworkSchemaCache();
  await getConfiguredNetworkSchemas();
}
