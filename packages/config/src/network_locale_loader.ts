import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { NetworkLocaleFileSchema, SchemaFetchError, fetchSchema, type NetworkLocaleFile } from '@dpg/schemas';

/** `file` names the file inside `locales/`; default `<locale>.json`, e.g. `consent.<locale>.json`. */
export type LoadNetworkLocaleOptions =
  | { source: 'local'; networkLocalFile: string; locale: string; file?: string }
  | { source: 'remote'; networkSourceUrl: string | undefined; locale: string; file?: string; fetchFn?: typeof fetch };

async function readLocal(networkLocalFile: string, file: string): Promise<unknown> {
  const path = join(dirname(resolve(process.cwd(), networkLocalFile)), 'locales', file);
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
}

async function fetchRemote(networkSourceUrl: string | undefined, file: string, fetchFn?: typeof fetch): Promise<unknown> {
  if (!networkSourceUrl) throw new Error(`locales/${file}: the network was loaded without a source URL`);
  const url = new URL(`locales/${file}`, networkSourceUrl);
  try {
    return await new fetchSchema(url, { resolveRefs: false, fetchFn }).getSchema();
  } catch (err) {
    if (err instanceof SchemaFetchError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Loads `locales/<locale>.json` beside `network.json` (signals-dpg#809): `null` when absent, so English is used.
 * Throws when the file cannot be read or fetched, is not valid JSON, or does not match the schema.
 */
export async function loadNetworkLocale(opts: LoadNetworkLocaleOptions): Promise<NetworkLocaleFile | null> {
  const file = opts.file ?? `${opts.locale}.json`;
  const raw =
    opts.source === 'local'
      ? await readLocal(opts.networkLocalFile, file)
      : await fetchRemote(opts.networkSourceUrl, file, opts.fetchFn);
  if (raw === null) return null;
  const parsed = NetworkLocaleFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`locales/${file}: ${parsed.error.issues[0]?.message ?? 'invalid'} at ${parsed.error.issues[0]?.path.join('.') ?? ''}`);
  }
  return parsed.data;
}
