import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import {
  fetchSchema,
  getDomainItemSchema,
  type NetworkConfigDocument,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { items } from '@dpg/database';
import { and, eq, inArray } from 'drizzle-orm';
import { getNetworkConfigs, refreshNetworkConfigs } from '@/network_configs';
import { refreshConsentConfigs } from '@/consent_configs';
import { refreshNetworkLabels } from '@/network_labels';

type CachedSchemaKind =
  | 'network_config'
  | 'domain_item_schema'
  | 'instance_custom_item_schema'
  | 'item_schema_url'
  | 'consent_config';

type CachedSchemaIndexEntry = {
  cache_key: string;
  kind: CachedSchemaKind;
  network?: string;
  brand?: string;
  domain?: string;
  item_type?: string;
  instance_url?: string;
  schema_url?: string;
  source: 'inline' | 'remote';
  cached_at: string;
  file_name: string;
};

type CachedSchemaIndex = {
  updated_at: string;
  entries: CachedSchemaIndexEntry[];
};

type CachedSchemaResult = CachedSchemaIndexEntry & {
  schema: Record<string, unknown>;
};

const NETWORK_ITEM_SCHEMA_FRAGMENT_PREFIX = '/item_schemas';

const CACHE_ROOT = join(tmpdir(), 'dpg-network-schema-cache');
const SCHEMA_DIR = join(CACHE_ROOT, 'schemas');
const INDEX_FILE = join(CACHE_ROOT, 'index.json');

async function ensureCachePaths() {
  await mkdir(SCHEMA_DIR, { recursive: true });
}

async function readIndex(): Promise<CachedSchemaIndex> {
  await ensureCachePaths();

  try {
    const contents = await readFile(INDEX_FILE, 'utf8');
    return JSON.parse(contents) as CachedSchemaIndex;
  } catch {
    return {
      updated_at: new Date(0).toISOString(),
      entries: [],
    };
  }
}

async function writeIndex(index: CachedSchemaIndex) {
  await ensureCachePaths();
  await writeFile(INDEX_FILE, JSON.stringify(index, null, 2), 'utf8');
}

async function cacheSchemaDocument(
  fields: Omit<CachedSchemaIndexEntry, 'cache_key' | 'cached_at' | 'file_name'>,
  schema: Record<string, unknown>
): Promise<CachedSchemaIndexEntry> {
  const index = await readIndex();
  const entry = { ...fields, cache_key: schemaCacheKey(fields) };
  const fileName = `${entry.cache_key}.json`;
  const nextEntry: CachedSchemaIndexEntry = {
    ...entry,
    cached_at: new Date().toISOString(),
    file_name: fileName,
  };

  await writeFile(join(SCHEMA_DIR, fileName), JSON.stringify(schema, null, 2), 'utf8');

  const nextEntries = index.entries.filter(
    (existing) => existing.cache_key !== entry.cache_key
  );

  nextEntries.push(nextEntry);

  await writeIndex({
    updated_at: new Date().toISOString(),
    entries: nextEntries.sort((left, right) =>
      left.cache_key.localeCompare(right.cache_key)
    ),
  });

  return nextEntry;
}

/** The provenance fields a cache key is built from. */
type CacheKeyFields = Pick<
  CachedSchemaIndexEntry,
  'kind' | 'network' | 'brand' | 'domain' | 'item_type' | 'instance_url' | 'schema_url'
>;

/**
 * The one cache key for an entry: its provenance in a fixed order. Every
 * writer (warm-up, refresh, first fetch) and every lookup builds keys here,
 * so they always agree.
 */
function schemaCacheKey(fields: CacheKeyFields) {
  return createHash('sha256')
    .update(
      [
        fields.kind,
        fields.network,
        fields.brand,
        fields.domain,
        fields.item_type,
        fields.instance_url,
        fields.schema_url,
      ]
        .filter(Boolean)
        .join('::')
    )
    .digest('hex');
}

/** Kinds written by lookups, which a refresh must keep up to date. */
const LOOKUP_KINDS: ReadonlySet<CachedSchemaKind> = new Set([
  'item_schema_url',
  'instance_custom_item_schema',
]);

/**
 * After a refresh rewrites a schema, also rewrites the other cached copies of
 * the same schema URL in the same network, so lookups serve the new version.
 */
async function overwriteLookupCopies(fields: CacheKeyFields, schema: Record<string, unknown>) {
  if (!fields.schema_url) return;
  const ownKey = schemaCacheKey(fields);
  const index = await readIndex();
  const copies = index.entries.filter(
    (entry) =>
      entry.cache_key !== ownKey &&
      LOOKUP_KINDS.has(entry.kind) &&
      entry.schema_url === fields.schema_url &&
      entry.network === fields.network
  );
  if (copies.length === 0) return;

  const now = new Date().toISOString();
  for (const copy of copies) {
    await writeFile(join(SCHEMA_DIR, copy.file_name), JSON.stringify(schema, null, 2), 'utf8');
  }
  const refreshed = new Set(copies.map((copy) => copy.cache_key));
  await writeIndex({
    updated_at: now,
    entries: index.entries.map((entry) =>
      refreshed.has(entry.cache_key) ? { ...entry, cached_at: now } : entry
    ),
  });
}

async function readSchemaFile(fileName: string): Promise<Record<string, unknown>> {
  const contents = await readFile(join(SCHEMA_DIR, fileName), 'utf8');
  return JSON.parse(contents) as Record<string, unknown>;
}

/**
 * Caches a network config, its domain item schemas and its instance custom
 * schemas. With `log`, a custom schema that cannot be fetched is logged and
 * skipped so one bad schema does not stop the warm-up; without it, the error
 * is raised.
 */
async function cacheNetworkConfigSchemas(
  networkConfig: NetworkConfigDocument,
  log?: FastifyBaseLogger
) {
  await cacheSchemaDocument(
    {
      kind: 'network_config',
      network: networkConfig.id,
      source: 'inline',
    },
    networkConfig as Record<string, unknown>
  );

  for (const domain of networkConfig.domains) {
    for (const [itemType, schema] of Object.entries(domain.item_schemas)) {
      const fields = {
        kind: 'domain_item_schema' as const,
        network: networkConfig.id,
        domain: domain.id,
        item_type: itemType,
        schema_url:
          buildNetworkItemSchemaUrl({
            networkConfig,
            domain: domain.id,
            itemType,
          }) ?? undefined,
      };
      await cacheSchemaDocument({ ...fields, source: 'inline' }, schema);
      await overwriteLookupCopies(fields, schema);
    }
  }

  for (const instance of networkConfig.instances) {
    for (const [itemType, schemaUrl] of Object.entries(
      instance.custom_item_schema_urls
    )) {
      let schema: Record<string, unknown>;
      try {
        schema = (await new fetchSchema(schemaUrl).getSchema()) as Record<string, unknown>;
      } catch (err) {
        if (!log) throw err;
        log.warn({ err, schema_url: schemaUrl }, 'schema warm-up skipped a custom schema');
        continue;
      }

      const fields = {
        kind: 'instance_custom_item_schema' as const,
        network: networkConfig.id,
        domain: instance.domain_id,
        item_type: itemType,
        instance_url: instance.instance_url,
        schema_url: schemaUrl,
      };
      await cacheSchemaDocument({ ...fields, source: 'remote' }, schema);
      await overwriteLookupCopies(fields, schema);
    }
  }
}

async function cacheConsentConfigs() {
  const consentConfigs = await refreshConsentConfigs();
  for (const entry of consentConfigs) {
    await cacheSchemaDocument(
      {
        kind: 'consent_config',
        network: entry.network,
        brand: entry.brand ?? undefined,
        source: 'inline',
      },
      entry.config as Record<string, unknown>
    );
  }
}

// Only items of the configured networks: a record copied from another
// exchange is stored under that exchange's id as item_network, and its
// item_schema_url points at the other exchange, which is never fetched here.
async function cacheReferencedItemSchemas(networkIds: string[], log: FastifyBaseLogger) {
  if (networkIds.length === 0) return;
  // Provenance is read too, so the warmed entry's cache key matches the one
  // the item read/update/lifecycle paths look up.
  const referencedSchemas = await db
    .selectDistinct({
      item_schema_url: items.item_schema_url,
      item_network: items.item_network,
      item_domain: items.item_domain,
      item_type: items.item_type,
    })
    .from(items)
    .where(inArray(items.item_network, networkIds));

  for (const entry of referencedSchemas) {
    if (!entry.item_schema_url) {
      continue;
    }

    // One bad schema must not abort the warm-up (in local mode that would stop
    // boot); it is fetched again on first use.
    try {
      await getOrFetchSchemaByUrl({
        schemaUrl: entry.item_schema_url,
        network: entry.item_network,
        domain: entry.item_domain,
        itemType: entry.item_type,
      });
    } catch (err) {
      log.warn({ err, schema_url: entry.item_schema_url }, 'schema warm-up skipped a schema');
    }
  }
}

/**
 * Wipe the on-disk schema cache. `getConfiguredNetworkSchemas` serves any
 * cached entry without re-reading the source config, and the cache survives
 * restarts, so local mode clears it on boot (see app.ts) for a network switch
 * in `.env` to take effect.
 */
export async function clearNetworkSchemaCache() {
  await rm(CACHE_ROOT, { recursive: true, force: true });
}

export async function refreshConsumedSchemas(log: FastifyBaseLogger) {
  const networkConfigs = await refreshNetworkConfigs();

  for (const networkConfig of networkConfigs) {
    await cacheNetworkConfigSchemas(networkConfig, log);
  }

  await cacheConsentConfigs();
  // Labels are built from the configs just reloaded, so rebuild them or they serve old text.
  await refreshNetworkLabels();

  await cacheReferencedItemSchemas(networkConfigs.map((config) => config.id), log);

  return getCachedSchemas();
}

export async function getCachedSchemas(filters?: {
  network?: string;
  domain?: string;
  itemType?: string;
  schemaUrl?: string;
}): Promise<CachedSchemaResult[]> {
  const index = await readIndex();
  const filteredEntries = index.entries.filter((entry) => {
    if (filters?.network && entry.network !== filters.network) {
      return false;
    }

    if (filters?.domain && entry.domain !== filters.domain) {
      return false;
    }

    if (filters?.itemType && entry.item_type !== filters.itemType) {
      return false;
    }

    if (filters?.schemaUrl && entry.schema_url !== filters.schemaUrl) {
      return false;
    }

    return true;
  });

  return Promise.all(
    filteredEntries.map(async (entry) => ({
      ...entry,
      schema: await readSchemaFile(entry.file_name),
    }))
  );
}

export async function getOrFetchSchemaByUrl(input: {
  schemaUrl: string;
  network?: string;
  domain?: string;
  itemType?: string;
  instanceUrl?: string;
  kind?: Extract<CachedSchemaKind, 'instance_custom_item_schema' | 'item_schema_url'>;
}) {
  const keyFields: CacheKeyFields = {
    kind: input.kind ?? 'item_schema_url',
    network: input.network,
    domain: input.domain,
    item_type: input.itemType,
    instance_url: input.instanceUrl,
    schema_url: input.schemaUrl,
  };
  const cacheKey = schemaCacheKey(keyFields);
  const index = await readIndex();
  const cachedEntry = index.entries.find((entry) => entry.cache_key === cacheKey);

  if (cachedEntry) {
    return readSchemaFile(cachedEntry.file_name);
  }

  const resolvedNetworkItemSchema = await resolveNetworkItemSchemaUrl(
    input.schemaUrl
  );
  const schema =
    resolvedNetworkItemSchema ??
    ((await new fetchSchema(input.schemaUrl).getSchema()) as Record<
      string,
      unknown
    >);

  await cacheSchemaDocument(
    { ...keyFields, source: 'remote' },
    schema
  );

  return schema;
}

export function buildNetworkItemSchemaUrl(input: {
  networkConfig: NetworkConfigDocument;
  domain: string;
  itemType: string;
}) {
  if (!input.networkConfig.source_url) {
    return null;
  }

  const url = new URL(input.networkConfig.source_url);
  url.hash = [
    NETWORK_ITEM_SCHEMA_FRAGMENT_PREFIX,
    encodeURIComponent(input.networkConfig.id),
    encodeURIComponent(input.domain),
    encodeURIComponent(input.itemType),
  ].join('/');

  return url.toString();
}

async function resolveNetworkItemSchemaUrl(schemaUrl: string) {
  const parsedUrl = new URL(schemaUrl);

  if (!parsedUrl.hash.startsWith(`#${NETWORK_ITEM_SCHEMA_FRAGMENT_PREFIX}/`)) {
    return null;
  }

  const [network, domain, itemType] = parsedUrl.hash
    .slice(1)
    .split('/')
    .slice(2)
    .map((entry) => decodeURIComponent(entry));

  if (!network || !domain || !itemType) {
    return null;
  }

  const networkConfigs = await getNetworkConfigs();
  const networkConfig = networkConfigs.find(
    (entry) =>
      entry.id === network &&
      entry.source_url &&
      withoutHash(entry.source_url) === withoutHash(schemaUrl)
  );

  if (!networkConfig) {
    return null;
  }

  return getDomainItemSchema(networkConfig, domain, itemType);
}

function withoutHash(input: string) {
  const url = new URL(input);
  url.hash = '';
  return url.toString();
}

export async function getConfiguredNetworkSchemas() {
  const cachedSchemas = await getCachedSchemas();

  if (cachedSchemas.length > 0) {
    return cachedSchemas;
  }

  const networkConfigs = await getNetworkConfigs();

  for (const networkConfig of networkConfigs) {
    await cacheNetworkConfigSchemas(networkConfig);
  }

  await cacheConsentConfigs();

  return getCachedSchemas();
}

export async function getCachedSchemaForItemType(input: {
  network: string;
  domain: string;
  itemType: string;
  instanceUrl?: string;
}) {
  const customEntries = await getCachedSchemas({
    network: input.network,
    domain: input.domain,
    itemType: input.itemType,
  });

  if (input.instanceUrl) {
    const matchingInstanceSchema = customEntries.find(
      (entry) =>
        entry.kind === 'instance_custom_item_schema' &&
        entry.instance_url === input.instanceUrl
    );

    if (matchingInstanceSchema) {
      return matchingInstanceSchema.schema;
    }
  }

  const matchingDomainSchema = customEntries.find(
    (entry) => entry.kind === 'domain_item_schema'
  );

  return matchingDomainSchema?.schema ?? null;
}

export async function hasCachedSchemaUrl(schemaUrl: string) {
  const index = await readIndex();
  return index.entries.some((entry) => entry.schema_url === schemaUrl);
}

export async function getItemSchemasForInstance(input: {
  network: string;
  domain: string;
  instanceUrl: string;
}) {
  return db
    .selectDistinct({
      item_type: items.item_type,
      item_schema_url: items.item_schema_url,
    })
    .from(items)
    .where(
      and(
        eq(items.item_network, input.network),
        eq(items.item_domain, input.domain),
        eq(items.item_instance_url, input.instanceUrl)
      )
    );
}
