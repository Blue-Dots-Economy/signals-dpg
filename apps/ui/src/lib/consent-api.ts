import axios from 'axios';
import { createApiClient } from './api-client';
import { readApiError } from './api-error';
import type {
  ConsentConfigDocument,
  ConsentRecord,
  ConsentRecordList,
  CreateConsentRecordBody,
  CreatedConsentRecord,
  CreateGuardianSignOffBody,
  GuardianSignOff,
} from '@dpg/schemas';

const apiClient = createApiClient();

interface ConsentConfigEntry {
  brand: string | null;
  schema: ConsentConfigDocument;
}

interface RawSchemaEntry {
  kind: string;
  network?: string;
  brand?: string;
  schema: unknown;
}

export async function fetchConsentConfigs(networkId: string): Promise<ConsentConfigEntry[]> {
  const response = await apiClient.get<RawSchemaEntry[]>('/api/v1/network/schemas', {
    params: { network: networkId },
  });
  return consentConfigsIn(response.data, networkId);
}

export function consentConfigsIn(
  entries: RawSchemaEntry[],
  networkId: string,
): ConsentConfigEntry[] {
  return entries
    .filter((e) => e.kind === 'consent_config' && e.network === networkId)
    .map((e) => ({ brand: e.brand ?? null, schema: e.schema as ConsentConfigDocument }));
}

/** The body of one consent record; `decision` defaults to `given` on the API. */
export type RecordConsentBody = Omit<CreateConsentRecordBody, 'decision'> & {
  decision?: CreateConsentRecordBody['decision'];
};

/** One key per write, so a retried request is answered from the first one. */
function idempotencyKey(): Record<string, string> {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? { 'Idempotency-Key': crypto.randomUUID() }
    : {};
}

/**
 * The brand a consent write names. The API refuses a brand that has no consent
 * override of its own, and the documents shown for such a brand are the
 * network default, so the write names no brand.
 */
async function withConsentBrand<T extends { network: string; brand?: string | null }>(
  body: T,
): Promise<T | Omit<T, 'brand'>> {
  if (!body.brand) return body;
  const configs = await fetchConsentConfigs(body.network);
  if (configs.some((e) => e.brand === body.brand)) return body;
  const { brand: _dropped, ...rest } = body;
  return rest;
}

/** `POST /consent-records`: records one consent given or withdrawn. */
export async function recordConsent(body: RecordConsentBody): Promise<CreatedConsentRecord> {
  const response = await apiClient.post<CreatedConsentRecord>('/api/v1/consent-records', await withConsentBrand(body), {
    headers: idempotencyKey(),
  });
  return response.data;
}

/**
 * Withdraws a consent at the version held. For `profile_creation` the API
 * pauses the profile (signals-dpg#1061).
 */
export async function withdrawConsent(
  body: Pick<CreateConsentRecordBody, 'network' | 'category' | 'item_id' | 'brand'>,
): Promise<CreatedConsentRecord> {
  return recordConsent({ ...body, decision: 'withdrawn' });
}

export interface ListConsentParams {
  network?: string;
  item_id?: string;
  /** Comma-joined on the wire. */
  categories?: ConsentRecord['category'][];
  /** Only the latest row per key: the effective state. */
  latest?: boolean;
}

/** Every page of `GET /consent-records` for the signed-in account. */
export async function listConsent(params: ListConsentParams): Promise<ConsentRecord[]> {
  const rows: ConsentRecord[] = [];
  let cursor: string | undefined;
  do {
    const response = await apiClient.get<ConsentRecordList>('/api/v1/consent-records', {
      params: {
        network: params.network,
        item_id: params.item_id,
        category: params.categories?.join(','),
        latest: params.latest === undefined ? undefined : String(params.latest),
        limit: 100,
        cursor,
      },
    });
    rows.push(...response.data.data);
    cursor = response.data.next_cursor;
  } while (cursor);
  return rows;
}

/**
 * `POST /guardian-sign-offs`: the signed-in guardian signs off a minor's
 * profile. The API asks for a code first (428); the shared guardian code
 * dialog collects it and the request is sent again unchanged.
 */
export async function guardianSignOff(body: CreateGuardianSignOffBody): Promise<GuardianSignOff> {
  const response = await apiClient.post<GuardianSignOff>('/api/v1/guardian-sign-offs', await withConsentBrand(body), {
    headers: idempotencyKey(),
    guardianSignOff: true,
  });
  return response.data;
}

/**
 * The current version named by a 409 `CONSENT_VERSION_STALE`: the document
 * changed while it was on screen. Null for any other failure.
 */
export function staleConsentVersion(err: unknown): number | null {
  const info = readApiError(err);
  if (info.status !== 409 || info.code !== 'CONSENT_VERSION_STALE') return null;
  const data: unknown = axios.isAxiosError(err) ? err.response?.data : undefined;
  const current = data && typeof data === 'object' && 'current_version' in data ? data.current_version : undefined;
  return typeof current === 'number' ? current : 0;
}
