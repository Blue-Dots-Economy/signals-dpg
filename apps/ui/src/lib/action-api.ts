import axios from 'axios';
import { createApiClient } from './api-client';
import { BulkSingleError, postBulkEnvelope, type BulkEnvelope } from './bulk';

/** The codes `GET /actions/{action_id}?reveal=contact` refuses with. */
export type ContactDetailsErrorCode =
  | 'UNAUTHORIZED'
  | 'ACTION_NOT_FOUND'
  | 'CONTACT_NOT_REVEALABLE'
  | 'CROSS_INSTANCE_REVEAL_NOT_SUPPORTED'
  | 'ITEM_NOT_FOUND'
  | 'REVEAL_AUDIT_FAILED'
  | 'INTERNAL_ERROR'
  | 'INTERNAL_SERVER_ERROR';

export interface ContactDetailsItem {
  item_id: string;
  item_network: string;
  item_domain: string;
  item_type: string;
  item_instance_url: string | null;
  item_schema_url: string | null;
  item_state: Record<string, unknown>;
  item_locations: Array<{ lat: number; lng: number; label?: string }>;
  verification_status?: 'pending' | 'verified';
  created_at: string;
  updated_at: string;
}

/** The `contact` part of `GET /actions/{action_id}?reveal=contact`. */
export interface ActionContact {
  /** false → `item` is the masked pre-reveal view (a party is not live/paused). */
  revealed: boolean;
  /** When not revealed: `self` = viewer's own profile not live; `other` = counterparty's. */
  reveal_blocked_reason?: 'self' | 'other' | 'retired';
  item: ContactDetailsItem;
}

/** Error thrown by getActionContactDetails on a non-2xx response. */
export interface ContactDetailsError extends Error {
  status: number;
  /** A `ContactDetailsErrorCode`, or another code the API added since. */
  code: string;
}

const apiClient = createApiClient();

/**
 * Actions always go to the same-origin API: the session is an origin-scoped
 * cookie, so a request to the item's recorded `item_instance_url` would carry no
 * session and return 401. `POST /actions` needs the source item to be
 * local anyway; the API forwards cross-instance hops to the target instance over
 * the HMAC-signed peer route, since the browser holds no peer credential.
 */
function actionClient() {
  return apiClient;
}

export interface ItemRef {
  item_network: string;
  item_domain: string;
  item_type: string;
  item_id: string;
}

export interface TargetItemRef extends ItemRef {
  item_instance_url: string;
}

/**
 * Key ActionModal uses to pass the consent block through `onSubmit(formData)`
 * into the caller's PerformActionPayload (see action-modal.tsx and home-page.tsx).
 */
export const ACTION_CONSENT_SENTINEL = '__consent' as const;

/** One action for `POST /api/v1/actions` (`performAction`, or one entry of `performActionsBulk`). */
export interface PerformActionPayload {
  action_type: string;
  source_item: ItemRef;
  target_item: TargetItemRef;
  requirements_snapshot: Record<string, unknown>;
  consent?: { acknowledged: true; version: number; brand?: string | null };
}

export interface PerformActionResponse {
  action_id: string;
  action_type: string;
  action_status: string;
  update_count: number;
  source_item_id: string;
  target_item_id: string;
}

/**
 * A status change (target user's response). `action_id` goes in the path of
 * `PATCH /actions/{action_id}`, and in each entry of `PATCH /actions`; the
 * new status is sent as `status`.
 */
export interface UpdateActionStatusPayload {
  action_id: string;
  action_status: string;
  remarks?: string;
  consent?: { acknowledged: true; version: number; brand?: string | null };
}

export interface UpdateActionStatusResponse {
  action_id: string;
  action_type: string;
  action_status: string;
  update_count: number;
}

/** The request body of a status change: the API names the new status `status`. */
const statusChange = ({ action_status, ...rest }: Omit<UpdateActionStatusPayload, 'action_id'>) => ({
  ...rest,
  status: action_status,
});

export interface FetchMyActionsQuery {
  action_id?: string;
  // One value or several (OR'd); the server normalizes both to an array.
  action_type?: string | string[];
  action_status?: string | string[];
  item_id?: string;
  /** Several of the caller's profiles; omitted = all of them. */
  item_ids?: string[];
  ownership_role?: 'all' | 'initiated' | 'received';
  /** Search on unmasked names only (see the server's `q`). */
  q?: string;
  /** Opt-in response parts. */
  include?: Array<'counts' | 'column_fields' | 'total'>;
  // Server default is 'recent'.
  sort?: 'recent' | 'oldest' | 'match_score' | 'distance';
  // Non-PII item_state facet selections on the counterparty item (OR within a
  // field, AND across fields). `domain` limits a selection to that domain.
  facets?: Array<{ domain?: string; field: string; values: string[] }>;
  limit?: number;
  /** `next_cursor` of the previous page, for the same filters and sort. */
  cursor?: string;
}

export interface Action {
  action_id: string;
  action_type: string;
  action_status: string;
  update_count: number;
  source_item_id: string;
  source_item_network: string;
  source_item_domain: string;
  source_item_type: string;
  source_item_owner: string | null;
  source_item_locations?: Array<{ lat: number; lng: number; label?: string }>;
  target_item_id: string;
  target_item_network: string;
  target_item_domain: string;
  target_item_type: string;
  target_item_owner: string | null;
  target_item_locations?: Array<{ lat: number; lng: number; label?: string }>;
  requirements_snapshot: Record<string, unknown>;
  // The actor's remark, or a system remark (e.g. the counterparty retired).
  remarks?: string | null;
  created_at: string;
  updated_at: string;
  ownership_roles: ('initiated' | 'received')[];
  // Resolved server-side from each item's display_name_field; falls back to the item id.
  source_item_name?: string | null;
  target_item_name?: string | null;
  // Null when not computed for this row (e.g. no location on one side for
  // distance, or the score service was not consulted).
  match_score?: number | null;
  distance_m?: number | null;
  /** `include=column_fields` only — non-private fields, no personal data. */
  counterparty?: {
    network: string;
    domain: string;
    item_type: string;
    column_fields: Record<string, unknown>;
  } | null;
}

/** `include=counts`: totals for the My Actions saved views. */
export interface OwnedActionCounts {
  all: number;
  needs_response: number;
  ready_to_export: number;
  sent: number;
}

/** `GET /api/v1/actions`: one page; `next_cursor` is absent on the last. */
export interface FetchMyActionsResponse {
  data: Action[];
  next_cursor?: string;
  /** `include=total` only: every matching row. */
  total?: number;
  /** `include=counts` only. */
  counts?: OwnedActionCounts;
}

/**
 * Guardian-OTP error codes an action failure can carry (a problem, or one
 * entry of a batch), so `action-modal` can branch on them.
 */
export type GuardianOtpErrorCode =
  | 'GUARDIAN_OTP_REQUIRED'
  | 'GUARDIAN_OTP_INVALID'
  | 'GUARDIAN_OTP_THROTTLED'
  | 'GUARDIAN_OTP_RATE_LIMITED'
  | 'OTP_PROVIDER_UNAVAILABLE';

const GUARDIAN_OTP_ERROR_CODES: readonly GuardianOtpErrorCode[] = [
  'GUARDIAN_OTP_REQUIRED',
  'GUARDIAN_OTP_INVALID',
  'GUARDIAN_OTP_THROTTLED',
  'GUARDIAN_OTP_RATE_LIMITED',
  'OTP_PROVIDER_UNAVAILABLE',
];

// The profile-consent guardian OTP routes (/u18/profile-consent/*) use different
// code strings; map them to the shared set so GuardianOtpDialog shows the right message.
const GUARDIAN_OTP_CODE_ALIASES: Record<string, GuardianOtpErrorCode> = {
  INVALID_OTP: 'GUARDIAN_OTP_INVALID',
  OTP_VERIFY_THROTTLED: 'GUARDIAN_OTP_THROTTLED',
  OTP_RATE_LIMITED: 'GUARDIAN_OTP_RATE_LIMITED',
  OTP_PROVIDER_UNAVAILABLE: 'OTP_PROVIDER_UNAVAILABLE',
};
/**
 * The upper-case code of an action failure: a problem body or a batch entry
 * carries the snake_case `code`, older bodies only the `error` alias.
 */
export function actionErrorCode(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const { code, error } = entry as { code?: unknown; error?: unknown };
  if (typeof code === 'string' && code) return code.toUpperCase();
  return typeof error === 'string' && error ? error : undefined;
}

/**
 * Classifies a failure (a problem body or a batch entry) as a
 * `GuardianOtpErrorCode`, or `null` if it is not one (including a success
 * entry, which has no code).
 */
export function guardianOtpErrorOf(entry: unknown): GuardianOtpErrorCode | null {
  const code = actionErrorCode(entry);
  if (code === undefined) return null;
  const known = GUARDIAN_OTP_ERROR_CODES.find((c) => c === code);
  return known ?? GUARDIAN_OTP_CODE_ALIASES[code] ?? null;
}

/** A minor's multi-request send or accept refused by the API (bulk turned off for minors). */
export const MINOR_BULK_ACTION_BLOCKED = 'MINOR_BULK_ACTION_BLOCKED';

/** Masked guardian contact (`sent_to`) carried by a thrown guardian-OTP error, if any. */
export function guardianSentToFromThrown(err: unknown): string | undefined {
  const sentTo = (err as { response?: { data?: { sent_to?: unknown } } } | null | undefined)?.response?.data?.sent_to;
  return typeof sentTo === 'string' && sentTo ? sentTo : undefined;
}

/**
 * Classifies a thrown error as a `GuardianOtpErrorCode`, or `null`. The action
 * calls throw a `BulkSingleError` with the code on `.code`; a raw axios error
 * carries it in its body. A 428 is the child-session guardian code, which goes
 * in a header rather than the body, so it is not one of these: the caller shows
 * its message instead.
 */
export function guardianOtpErrorFromThrown(err: unknown): GuardianOtpErrorCode | null {
  const status = (err as { response?: { status?: unknown } } | null | undefined)?.response?.status;
  if (status === 428) return null;
  if (axios.isAxiosError(err)) {
    return guardianOtpErrorOf(err.response?.data);
  }
  return guardianOtpErrorOf({ code: (err as { code?: unknown } | null | undefined)?.code });
}

/**
 * The `errors[]` of an action problem, as the `fields` the action form reads:
 * `/requirements_snapshot/a/b` is the form's `a.b`.
 */
function requirementFields(errors: unknown): Record<string, string> | undefined {
  if (!Array.isArray(errors)) return undefined;
  const fields: Record<string, string> = {};
  for (const entry of errors) {
    const pointer = (entry as { pointer?: unknown } | null)?.pointer;
    const detail = (entry as { detail?: unknown } | null)?.detail;
    if (typeof pointer !== 'string' || typeof detail !== 'string') continue;
    const match = /^\/requirements_snapshot\/(.+)$/.exec(pointer);
    if (match?.[1]) fields[match[1].replaceAll('/', '.')] = detail;
  }
  return Object.keys(fields).length > 0 ? fields : undefined;
}

/**
 * Runs a single-action call, turning an action problem (RFC 9457) into a
 * `BulkSingleError` with the code upper-cased, its field messages and the
 * masked guardian contact, so the action modals read every failure one way.
 * Any other failure (no body, no `code`) is rethrown untouched.
 */
async function singleAction<T>(request: Promise<{ data: T }>): Promise<T> {
  try {
    return (await request).data;
  } catch (err) {
    if (!axios.isAxiosError(err) || !err.response) throw err;
    const body = (err.response.data ?? {}) as { code?: unknown; message?: unknown; errors?: unknown; sent_to?: unknown };
    const code = typeof body.code === 'string' ? actionErrorCode(body) : undefined;
    if (code === undefined) throw err;
    throw new BulkSingleError(
      code,
      typeof body.message === 'string' ? body.message : 'Request failed',
      err.response.status,
      requirementFields(body.errors),
      typeof body.sent_to === 'string' ? body.sent_to : undefined,
    );
  }
}

const withGuardianOtp = <T extends object>(payload: T, guardianOtp?: string) =>
  guardianOtp ? { ...payload, guardian_otp: guardianOtp } : payload;

/**
 * Starts an action on the source item's instance, which forwards it to the
 * target: `POST /api/v1/actions` with one object, answered `201` with the action.
 *
 * @param _sourceInstanceUrl - Ignored; the action always goes to this origin
 *   (see `actionClient`).
 * @param guardianOtp - Guardian OTP to resubmit with after
 *   `GUARDIAN_OTP_REQUIRED`. Sent as `guardian_otp`.
 */
export async function performAction(
  payload: PerformActionPayload,
  _sourceInstanceUrl?: string,
  guardianOtp?: string,
): Promise<PerformActionResponse> {
  return singleAction(actionClient().post<PerformActionResponse>('/api/v1/actions', withGuardianOtp(payload, guardianOtp)));
}

/**
 * Target user's response to an action (accept, reject, complete):
 * `PATCH /api/v1/actions/{action_id}`.
 *
 * @param guardianOtp - Guardian OTP to resubmit with after
 *   `GUARDIAN_OTP_REQUIRED`. Sent as `guardian_otp`.
 */
export async function updateActionStatus(
  payload: UpdateActionStatusPayload,
  guardianOtp?: string,
): Promise<UpdateActionStatusResponse> {
  const { action_id, ...change } = payload;
  return singleAction(
    apiClient.patch<UpdateActionStatusResponse>(
      `/api/v1/actions/${encodeURIComponent(action_id)}`,
      withGuardianOtp(statusChange(change), guardianOtp),
    ),
  );
}

/**
 * Performs several actions in one `POST /api/v1/actions` with an array body.
 * Returns the whole result envelope, one entry per action, so callers can
 * show partial success.
 */
export async function performActionsBulk(
  payloads: PerformActionPayload[],
  _sourceInstanceUrl?: string,
  guardianOtp?: string,
): Promise<BulkEnvelope<PerformActionResponse>> {
  // One guardian OTP on every entry clears a minor's whole batch.
  const body = payloads.map((payload) => withGuardianOtp(payload, guardianOtp));
  return postBulkEnvelope<PerformActionResponse>(
    actionClient().post<BulkEnvelope<PerformActionResponse>>('/api/v1/actions', body),
  );
}

/** Bulk status change (`PATCH /api/v1/actions`): returns the whole result envelope. */
export async function updateActionStatusBulk(
  payloads: UpdateActionStatusPayload[],
  guardianOtp?: string,
): Promise<BulkEnvelope<UpdateActionStatusResponse>> {
  // One guardian OTP on every entry clears a minor's whole batch.
  const body = payloads.map(({ action_id, ...change }) =>
    withGuardianOtp({ action_id, ...statusChange(change) }, guardianOtp),
  );
  return postBulkEnvelope<UpdateActionStatusResponse>(
    apiClient.patch<BulkEnvelope<UpdateActionStatusResponse>>('/api/v1/actions', body),
  );
}

/**
 * Appends a single-or-array param as repeated keys, which the server
 * normalizes to an array.
 */
function appendRepeated(params: URLSearchParams, key: string, value: string | string[] | undefined) {
  if (value === undefined) return;
  for (const v of Array.isArray(value) ? value : [value]) {
    params.append(key, v);
  }
}

/**
 * Appends `facets` in the `qs` bracket notation `/actions` parses
 * (`facets[0][field]=..&facets[0][values][0]=..`) via `fastify-qs`. Do not
 * JSON-encode it: the query string parser would not read it.
 */
function appendFacets(params: URLSearchParams, facets: FetchMyActionsQuery['facets']) {
  if (!facets?.length) return;
  facets.forEach((facet, i) => {
    if (facet.domain) params.append(`facets[${i}][domain]`, facet.domain);
    params.append(`facets[${i}][field]`, facet.field);
    facet.values.forEach((v, j) => {
      params.append(`facets[${i}][values][${j}]`, v);
    });
  });
}

/** One page of the caller's actions (`GET /api/v1/actions`); `ownership_role` defaults to 'all'. */
export async function fetchMyActions(
  query: FetchMyActionsQuery = {},
  signal?: AbortSignal
): Promise<FetchMyActionsResponse> {
  const params = new URLSearchParams();

  params.set('ownership_role', query.ownership_role ?? 'all');

  if (query.action_id) params.set('action_id', query.action_id);
  appendRepeated(params, 'action_type', query.action_type);
  appendRepeated(params, 'action_status', query.action_status);
  if (query.item_id) params.set('item_id', query.item_id);
  appendRepeated(params, 'item_ids', query.item_ids);
  if (query.q?.trim()) params.set('q', query.q.trim());
  appendRepeated(params, 'include', query.include);
  if (query.sort) params.set('sort', query.sort);
  appendFacets(params, query.facets);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor) params.set('cursor', query.cursor);

  const response = await apiClient.get<FetchMyActionsResponse>('/api/v1/actions', {
    params,
    signal,
  });
  return response.data;
}

/**
 * The counterparty's profile on an action, with its contact when the action's
 * status reveals it (`GET /api/v1/actions/{action_id}?reveal=contact`). A
 * masked view comes back with `revealed: false`; a refusal throws a
 * `ContactDetailsError` carrying the problem's code.
 */
export async function getActionContactDetails(actionId: string): Promise<ActionContact> {
  try {
    const response = await apiClient.get<{ contact?: ActionContact }>(
      `/api/v1/actions/${encodeURIComponent(actionId)}`,
      {
        params: new URLSearchParams({ reveal: 'contact' }),
        headers: { 'Cache-Control': 'no-store' },
      },
    );
    const contact = response.data.contact;
    if (!contact) throw new Error('The action read came back without its contact.');
    return contact;
  } catch (err) {
    if (axios.isAxiosError(err) && err.response) {
      const body = (err.response.data ?? {}) as { code?: unknown; error?: unknown; message?: unknown };
      const message = typeof body.message === 'string' ? body.message : `HTTP error ${err.response.status}`;
      const typed = new Error(message) as ContactDetailsError;
      typed.status = err.response.status;
      typed.code = actionErrorCode(body) ?? 'INTERNAL_SERVER_ERROR';
      throw typed;
    }
    throw err;
  }
}
