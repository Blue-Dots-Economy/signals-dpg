import { createApiClient } from './api-client';

const apiClient = createApiClient();

export type ItemLocation = { lat: number; lng: number; label?: string };

export interface CreateItemPayload {
  item_network: string;
  item_domain: string;
  item_type: string;
  item_instance_url?: string;
  item_schema_url?: string;
  item_state: Record<string, unknown>;
  item_locations?: ItemLocation[];
  consent?: { category: 'profile_creation'; version: number; brand?: string | null };
  /** A child's profile held by the signed-in parent or guardian: the child's birth year. */
  subject_birth_year?: number;
  /** The child's own phone or email, optional; needs `subject_birth_year`. */
  subject_contact?: { phone?: string; email?: string };
}

export interface CreateItemResponse {
  item_type: string;
  item_id: string;
  /** Set when the live profile limit kept the profile in draft. */
  message?: string;
}

export interface FetchItemsQuery {
  item_id?: string;
  item_network: string;
  item_domain: string;
  item_type: string;
  item_instance_url?: string;
  item_schema_url?: string;
  created_by_me?: boolean;
  /** Include retired profiles (excluded by default), so the login redirect does
   * not treat a retired-only user as profile-less. */
  include_retired?: boolean;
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
  lifecycle_status?: 'draft' | 'live' | 'paused' | 'retired';
  verification_status?: 'pending' | 'verified';
  /** Owner reads only (`/item/fetch`): the participant's own verification view. */
  verification?: { status: 'pending' | 'verified' | 'not_applicable'; verified_fields: string[] };
  /** Owner reads only (`/item/fetch`): the profile is a child's, held by this account. */
  subject_is_minor?: boolean;
  // Set only on discover BFF items: the cosine relevance score, rescaled by
  // `fetchDiscover` from the wire's ~0-1 to 0-100 (see `toPercentScale`).
  // `distanceMeters` mirrors the discover response shape and is unused.
  score?: number;
  distanceMeters?: number;
}

export interface FetchItemsResponse {
  meta: {
    total: number;
    limit: number;
    offset: number;
    // Set only by the inter-instance network fetch (`fetchNetworkItems`):
    // `partial` is true when a peer instance did not answer in time.
    partial?: boolean;
    unavailable_instances?: string[];
  };
  items: Item[];
}

export interface UpdateItemPayload {
  item_instance_url?: string;
  item_schema_url?: string;
  item_state?: Record<string, unknown>;
  item_locations?: ItemLocation[];
}

export interface UpdateItemResponse {
  item: Item;
  /** Set when the live profile limit kept the profile in draft. */
  message?: string;
}

export interface ApiError {
  error: string;
  message: string;
}

export async function createItem(payload: CreateItemPayload): Promise<CreateItemResponse> {
  const response = await apiClient.post<CreateItemResponse>('/api/v1/item/create', payload);
  return response.data;
}

export async function fetchItems(query: FetchItemsQuery, signal?: AbortSignal): Promise<FetchItemsResponse> {
  const params = new URLSearchParams();

  params.set('item_network', query.item_network);
  params.set('item_domain', query.item_domain);
  params.set('item_type', query.item_type);

  if (query.item_id) params.set('item_id', query.item_id);
  if (query.item_instance_url) params.set('item_instance_url', query.item_instance_url);
  if (query.item_schema_url) params.set('item_schema_url', query.item_schema_url);
  if (query.created_by_me) params.set('created_by_me', 'true');
  if (query.include_retired) params.set('include_retired', 'true');
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.offset !== undefined) params.set('offset', String(query.offset));

  const response = await apiClient.get<FetchItemsResponse>('/api/v1/item/fetch', { params, signal });
  return response.data;
}

// Page size for fetchAllItems: 300 profiles (the provider total limit) is 3 requests.
const FETCH_PAGE_SIZE = 100;

/** Every item matching `query`, fetched page by page until `meta.total` is reached. */
export async function fetchAllItems(
  query: Omit<FetchItemsQuery, 'limit' | 'offset'>,
  signal?: AbortSignal,
): Promise<Item[]> {
  const all: Item[] = [];
  for (;;) {
    const res = await fetchItems({ ...query, limit: FETCH_PAGE_SIZE, offset: all.length }, signal);
    all.push(...res.items);
    if (res.items.length === 0 || all.length >= res.meta.total) return all;
  }
}

export async function updateItem(itemId: string, payload: UpdateItemPayload): Promise<UpdateItemResponse> {
  const response = await apiClient.patch<UpdateItemResponse>(`/api/v1/item/${itemId}`, payload);
  return response.data;
}

export type ItemLifecycleAction = 'pause' | 'unpause' | 'retire';

export interface ItemLifecycleResponse {
  item_id: string;
  lifecycle_status: 'draft' | 'live' | 'paused' | 'retired';
}

/**
 * Changes a profile's lifecycle. `pause` is valid only on `live`; `unpause`
 * recomputes draft/live from the current data. `retire` is terminal: it wipes
 * PII, cancels open connections, de-indexes the profile and removes it from the
 * owner's list.
 */
export async function setItemLifecycle(
  itemId: string,
  action: ItemLifecycleAction,
): Promise<ItemLifecycleResponse> {
  const response = await apiClient.post<ItemLifecycleResponse>('/api/v1/item/lifecycle', {
    item_id: itemId,
    action,
  });
  return response.data;
}

export {
  type ItemRef,
  type TargetItemRef,
  type PerformActionPayload,
  type PerformActionResponse,
  performAction,
  performActionsBulk,
} from './action-api';
