import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { FeatureConfigSchema, SchemaFetchError, fetchSchema, type FeatureConfig } from '@dpg/schemas';

export type LoadFeatureConfigOptions =
  | { source: 'local'; networkLocalFile: string }
  | { source: 'remote'; networkSourceUrl: string | undefined; fetchFn?: typeof fetch };

async function readLocal(networkLocalFile: string): Promise<unknown> {
  const path = join(dirname(resolve(process.cwd(), networkLocalFile)), 'config.json');
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
}

async function fetchRemote(networkSourceUrl: string | undefined, fetchFn?: typeof fetch): Promise<unknown> {
  if (!networkSourceUrl) throw new Error('config.json: the served network was loaded without a source URL');
  const url = new URL('config.json', networkSourceUrl);
  try {
    return await new fetchSchema(url, { resolveRefs: false, fetchFn }).getSchema();
  } catch (err) {
    if (err instanceof SchemaFetchError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Loads `config.json` from beside `network.json`: from disk in local mode, from the network URL's folder in remote mode.
 *
 * Returns `null` when there is no file (every feature off).
 * Throws when the file cannot be read or fetched, is not valid JSON, or does not match the schema.
 */
export async function loadFeatureConfig(opts: LoadFeatureConfigOptions): Promise<FeatureConfig | null> {
  const raw = opts.source === 'local' ? await readLocal(opts.networkLocalFile) : await fetchRemote(opts.networkSourceUrl, opts.fetchFn);
  return raw === null ? null : FeatureConfigSchema.parse(raw);
}
