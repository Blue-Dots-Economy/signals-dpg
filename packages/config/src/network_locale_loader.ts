import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { NetworkLocaleFileSchema, SchemaFetchError, fetchSchema, type NetworkLocaleFile } from '@dpg/schemas';

export type LoadNetworkLocaleOptions =
  | { source: 'local'; networkLocalFile: string; locale: string }
  | { source: 'remote'; networkSourceUrl: string | undefined; locale: string; fetchFn?: typeof fetch };

async function readLocal(networkLocalFile: string, locale: string): Promise<unknown> {
  const path = join(dirname(resolve(process.cwd(), networkLocalFile)), 'locales', `${locale}.json`);
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
}

async function fetchRemote(networkSourceUrl: string | undefined, locale: string, fetchFn?: typeof fetch): Promise<unknown> {
  if (!networkSourceUrl) throw new Error(`locales/${locale}.json: the network was loaded without a source URL`);
  const url = new URL(`locales/${locale}.json`, networkSourceUrl);
  try {
    return await new fetchSchema(url, { resolveRefs: false, fetchFn }).getSchema();
  } catch (err) {
    if (err instanceof SchemaFetchError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Loads `locales/<locale>.json` from beside `network.json` (signals-dpg#809):
 * from disk in local mode, from the network URL's folder in remote mode.
 *
 * Returns `null` when there is no file (that language falls back to English).
 * Throws when the file cannot be read or fetched, is not valid JSON, or does not match the schema.
 */
export async function loadNetworkLocale(opts: LoadNetworkLocaleOptions): Promise<NetworkLocaleFile | null> {
  const raw =
    opts.source === 'local'
      ? await readLocal(opts.networkLocalFile, opts.locale)
      : await fetchRemote(opts.networkSourceUrl, opts.locale, opts.fetchFn);
  if (raw === null) return null;
  const parsed = NetworkLocaleFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`locales/${opts.locale}.json: ${parsed.error.issues[0]?.message ?? 'invalid'} at ${parsed.error.issues[0]?.path.join('.') ?? ''}`);
  }
  return parsed.data;
}
