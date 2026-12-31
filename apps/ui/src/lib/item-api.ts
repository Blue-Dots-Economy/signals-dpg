import { createApiClient } from './api-client';

const apiClient = createApiClient();

export type ItemLocation = { lat: number; lng: number; label?: string };

export interface CreateItemPayload {
  item_network: string;
  item_domain: string;
  item_type: string;
  item_state: Record<string, unknown>;
  item_locations?: ItemLocation[];
  consent?: { category: 'profile_creation'; version: number; brand?: string | null };
  /** A child's profile held by the signed-in parent or guardian: the child's birth year. */
  subject_birth_year?: number;
  /** The phone or email the child signs in with, optional; needs `subject_birth_year`. */
  subject_contact?: { phone?: string; email?: string };
}

export type ItemLifecycleStatus = 'draft' | 'live' | 'paused' | 'retired';

/** `GET /items` filters. List params are sent as comma lists. */
export interface ListItemsQuery {
  item_network?: string;
  item_domain?: string;
  item_type?: string;
  item_id?: string[];
  /** The owner's own account id: lets a list carry `reveal`. */
  account_id?: string;
  /** Omitted: every status but `retired`. */
  lifecycle_status?: ItemLifecycleStatus[];
  include?: Array<'verification' | 'consent' | 'total'>;
  reveal?: Array<'private_state'>;
  limit?: number;
  cursor?: string;
}

export interface ListItemsResponse {
  data: Item[];
  next_cursor?: string;
  total?: number;
}

/** The inter-instance network fetch's query (`network-api`). */
export interface FetchItemsQuery {
  item_id?: string;
  item_network: string;
  item_domain: string;
  item_type: string;
  item_instance_url?: string;
  item_schema_url?: string;
  limit?: number;
  offset?: number;
}

export interface Item {
  item_id: string;
  item_network: string;
  item_domain: string;
  item_type: string;
  item_instance_url: string | null;
  item_schema_url: string | null;
  item_state: Record<string, unknown>;
  item_locations: ItemLocation[];
  created_at: string;
  updated_at: string;
  lifecycle_status?: ItemLifecycleStatus;
  verification_status?: 'pending' | 'verified';
  /** Names of the details the person's coordinator has verified; missing on older instances. */
  verified_fields?: string[];
  /** Row version; the write routes take `"<version>"` as an If-Match tag. */
  version?: number;
  /** Owner reads only: the participant's own verification view. */
  verification?: OwnVerificationView;
  /** Owner reads only: the profile is a child's, held by this account. */
  subject_is_minor?: boolean;
  /** Own reads: the caller owns the profile, or is a contact the profile names (#1208). */
  access?: 'owner' | 'named_contact';
  /** With `access: 'named_contact'`: the roles the profile names the caller in. */
  named_contact_roles?: string[];
  /** Create and edit answers only: named-contact roles given no access, as their phone and email do not match one person. */
  contacts_to_check?: string[];
  // Set only on discover BFF items: the cosine relevance score, rescaled by
  // `fetchDiscover` from the wire's ~0-1 to 0-100 (see `toPercentScale`).
  // `distanceMeters` mirrors the discover response shape and is unused.
  score?: number;
  distanceMeters?: number;
}

/** Another exchange's record, held here as a read-only copy: stored
 *  under the id of the exchange that holds it, not the network browsed. */
export function isOtherExchangeItem(
  item: Pick<Item, 'item_network'> | null | undefined,
  networkId: string | null | undefined,
): boolean {
  return Boolean(item && networkId && item.item_network !== networkId);
}

/** An item read by id with the tag a later write must send as `If-Match`. */
export type EditableItem = Item & { etag: string };

/** The inter-instance network fetch's response (`network-api`). */
export interface FetchItemsResponse {
  meta: {
    total: number;
    limit: number;
    offset: number;
    // `partial` is true when a peer instance did not answer in time.
    partial?: boolean;
    unavailable_instances?: string[];
  };
  items: Item[];
}

/** The only fields `PATCH /items/{id}` accepts; anything else is a 400. */
export interface UpdateItemPayload {
  item_state?: Record<string, unknown>;
  item_locations?: ItemLocation[];
}

/** The participant's own verification view: ticks, details sent back for a re-check, and empty required details. */
export interface OwnVerificationView {
  status: 'pending' | 'verified' | 'not_applicable';
  verified_fields: string[];
  pending_recheck: string[];
  missing_required: string[];
}

export interface ApiError {
  error: string;
  message: string;
}

/** The verification block the read routes send; the field detail comes only with `reveal=private_state`. */
interface WireVerification {
  status: 'pending' | 'verified' | 'not_applicable';
  /** The details ticked now, on a pending profile too. */
  verified_fields?: string[];
  /** Ticked, then edited by the participant. */
  pending_recheck?: string[];
  missing_required?: string[];
}

type WireItem = Omit<Item, 'verification'> & { verification?: WireVerification };

/** The owner's view of verification without who verified and when, which stay off the page. */
function toItem({ verification, ...rest }: WireItem): Item {
  if (!verification) return rest;
  return {
    ...rest,
    verification: {
      status: verification.status,
      verified_fields: verification.verified_fields ?? rest.verified_fields ?? [],
      pending_recheck: verification.pending_recheck ?? [],
      missing_required: verification.missing_required ?? [],
    },
  };
}

export async function createItem(payload: CreateItemPayload): Promise<Item> {
  const response = await apiClient.post<WireItem>('/api/v1/items', payload);
  return toItem(response.data);
}

function setList(params: URLSearchParams, key: string, values: readonly string[] | undefined) {
  if (values && values.length > 0) params.set(key, values.join(','));
}

/** One page of the caller's own items. */
export async function fetchItems(query: ListItemsQuery, signal?: AbortSignal): Promise<ListItemsResponse> {
  const params = new URLSearchParams();
  if (query.item_network) params.set('item_network', query.item_network);
  if (query.item_domain) params.set('item_domain', query.item_domain);
  if (query.item_type) params.set('item_type', query.item_type);
  setList(params, 'item_id', query.item_id);
  if (query.account_id) params.set('account_id', query.account_id);
  setList(params, 'lifecycle_status', query.lifecycle_status);
  setList(params, 'include', query.include);
  setList(params, 'reveal', query.reveal);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor) params.set('cursor', query.cursor);

  const response = await apiClient.get<{ data: WireItem[]; next_cursor?: string; total?: number }>(
    '/api/v1/items',
    { params, signal },
  );
  return { ...response.data, data: response.data.data.map((item) => toItem(item)) };
}

// The list's maximum page size: 300 profiles (the provider total limit) is 3 requests.
const FETCH_PAGE_SIZE = 100;

/** Pages `fetchAllItems` reads at most: 5,000 items, far above any owner's profile limit. */
export const FETCH_ALL_MAX_PAGES = 50;

/**
 * Every item matching `query`, following `next_cursor` until the last page.
 * A cursor seen before, or the page cap, also ends it, so a server that keeps
 * handing back a cursor cannot loop the caller forever. A failed first page
 * throws; a later one ends the list with the pages already read.
 */
export async function fetchAllItems(
  query: Omit<ListItemsQuery, 'limit' | 'cursor'>,
  signal?: AbortSignal,
): Promise<Item[]> {
  const all: Item[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < FETCH_ALL_MAX_PAGES; page++) {
    let res: ListItemsResponse;
    try {
      res = await fetchItems({ ...query, limit: FETCH_PAGE_SIZE, ...(cursor ? { cursor } : {}) }, signal);
    } catch (err) {
      if (page === 0 || signal?.aborted) throw err;
      return all;
    }
    all.push(...res.data);
    if (!res.next_cursor || res.data.length === 0 || seen.has(res.next_cursor)) return all;
    seen.add(res.next_cursor);
    cursor = res.next_cursor;
  }
  return all;
}

/**
 * The tag a write of this read must send as `If-Match`. Never a made-up one:
 * a wrong tag answers every save with 412, again after each reload.
 */
function editTag(header: unknown, version: number | undefined): string {
  if (typeof header === 'string' && header !== '') return header;
  if (typeof version === 'number') return `"${version}"`;
  throw new Error('The item read carried no ETag and no version, so it cannot be saved safely.');
}

function isNotFound(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('response' in err)) return false;
  const { response } = err;
  return typeof response === 'object' && response !== null && 'status' in response && response.status === 404;
}

/**
 * One of the caller's items by id, with the tag to send as `If-Match` on the
 * next write. `null` when the caller cannot see it. The read's ETag is used
 * when the browser can read it; otherwise (a read with `include` carries none,
 * and a cross-origin response hides the header) the row version, which the
 * write routes accept as `"<version>"`.
 */
export async function getItem(
  itemId: string,
  opts: { include?: Array<'verification' | 'consent'>; reveal?: Array<'private_state'> } = {},
  signal?: AbortSignal,
): Promise<EditableItem | null> {
  const params = new URLSearchParams();
  setList(params, 'include', opts.include);
  setList(params, 'reveal', opts.reveal);
  try {
    const response = await apiClient.get<WireItem>(`/api/v1/items/${encodeURIComponent(itemId)}`, {
      params,
      signal,
    });
    return { ...toItem(response.data), etag: editTag(response.headers?.etag, response.data.version) };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/**
 * A merge patch of one item, landing only on the version `ifMatch` names: a
 * newer write in between answers 412 `VERSION_MISMATCH`.
 */
export async function updateItem(itemId: string, payload: UpdateItemPayload, ifMatch: string): Promise<Item> {
  const response = await apiClient.patch<WireItem>(`/api/v1/items/${encodeURIComponent(itemId)}`, payload, {
    headers: { 'Content-Type': 'application/merge-patch+json', 'If-Match': ifMatch },
  });
  return toItem(response.data);
}

export type ItemLifecycleAction = 'pause' | 'unpause' | 'retire';

/**
 * Changes a profile's lifecycle. `pause` is valid only on `live`; `unpause`
 * recomputes draft/live from the current data. `retire` is terminal: it wipes
 * PII, cancels open connections, de-indexes the profile and removes it from the
 * owner's list.
 */
export async function setItemLifecycle(itemId: string, action: ItemLifecycleAction): Promise<Item> {
  const response = await apiClient.post<WireItem>(`/api/v1/items/${encodeURIComponent(itemId)}/lifecycle`, {
    action,
  });
  return toItem(response.data);
}

export {
  type ItemRef,
  type TargetItemRef,
  type PerformActionPayload,
  type PerformActionResponse,
  performAction,
  performActionsBulk,
} from './action-api';
