import { describe, it, expect, vi, beforeEach } from 'vitest';

// #439 Task 8 — fetchMyActions must serialize the new sort/facets/status/type
// params the way the server's `GET /actions` route (ListActionsQuerySchema
// + `fastify-qs`, apps/api/src/app.ts) parses them:
// - `action_status`/`action_type`: a single value sets once; an array value
//   appends REPEATED entries under the same key (the schema's
//   `z.union([string, array]).transform(toStringArray)` accepts either).
// - `facets`: qs bracket-notation (`facets[0][field]`, `facets[0][values][0]`,
//   ...) — NOT JSON — because the route registers `fastify-qs` specifically to
//   parse that nested array-of-objects shape into `facets` server-side. This
//   differs from discover's `filters`, which travels as a POST JSON body.
// Mocks the shared axios client so the exact `URLSearchParams` sent can be
// inspected without a real HTTP call (mirrors network-api.test.ts).
const { mockGet, mockPost } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn() }));
vi.mock('./api-client', () => ({
  createApiClient: () => ({ get: mockGet, post: mockPost }),
}));

import { AxiosError, AxiosHeaders } from 'axios';
import {
  fetchMyActions,
  getActionContactDetails,
  guardianOtpErrorFromThrown,
  guardianOtpErrorOf,
  guardianSentToFromThrown,
  performAction,
  performActionsBulk,
  updateActionStatus,
  updateActionStatusBulk,
  type FetchMyActionsResponse,
  type PerformActionPayload,
} from './action-api';
import { BulkSingleError } from './bulk';

const emptyResponse: FetchMyActionsResponse = { data: [] };

describe('fetchMyActions param serialization (#439 Task 8)', () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockGet.mockResolvedValue({ data: emptyResponse });
  });

  it('serializes a single action_status/action_type as one param each (unchanged behavior)', async () => {
    await fetchMyActions({ action_status: 'pending', action_type: 'apply' });

    const params = mockGet.mock.calls[0][1].params as URLSearchParams;
    expect(params.getAll('action_status')).toEqual(['pending']);
    expect(params.getAll('action_type')).toEqual(['apply']);
  });

  it('serializes an array action_status/action_type as REPEATED params, not a comma-joined string', async () => {
    await fetchMyActions({
      action_status: ['pending', 'accepted'],
      action_type: ['apply', 'invite'],
    });

    const params = mockGet.mock.calls[0][1].params as URLSearchParams;
    expect(params.getAll('action_status')).toEqual(['pending', 'accepted']);
    expect(params.getAll('action_type')).toEqual(['apply', 'invite']);
  });

  it('sets sort as a single param when provided, and omits it otherwise', async () => {
    await fetchMyActions({ sort: 'distance' });
    let params = mockGet.mock.calls[0][1].params as URLSearchParams;
    expect(params.get('sort')).toBe('distance');

    mockGet.mockClear();
    await fetchMyActions({});
    params = mockGet.mock.calls[0][1].params as URLSearchParams;
    expect(params.has('sort')).toBe(false);
  });

  it('encodes facets as qs bracket-notation (field + repeated indexed values), not JSON', async () => {
    await fetchMyActions({
      facets: [
        { field: 'looking_for', values: ['maths', 'science'] },
        { field: 'gender', values: ['female'] },
      ],
    });

    const params = mockGet.mock.calls[0][1].params as URLSearchParams;
    expect(params.get('facets[0][field]')).toBe('looking_for');
    expect(params.getAll('facets[0][values][0]')).toEqual(['maths']);
    expect(params.getAll('facets[0][values][1]')).toEqual(['science']);
    expect(params.get('facets[1][field]')).toBe('gender');
    expect(params.getAll('facets[1][values][0]')).toEqual(['female']);
    // Never JSON-encoded — the server's querystring parser (fastify-qs) is
    // what turns the bracket keys into a nested array, not a JSON.parse.
    expect([...params.keys()].some((k) => k === 'facets')).toBe(false);
  });

  it('omits facets entirely when not provided or empty', async () => {
    await fetchMyActions({});
    let params = mockGet.mock.calls[0][1].params as URLSearchParams;
    expect([...params.keys()].some((k) => k.startsWith('facets'))).toBe(false);

    mockGet.mockClear();
    await fetchMyActions({ facets: [] });
    params = mockGet.mock.calls[0][1].params as URLSearchParams;
    expect([...params.keys()].some((k) => k.startsWith('facets'))).toBe(false);
  });

  it('still forwards item_id and ownership_role as before', async () => {
    await fetchMyActions({ item_id: 'item-123', ownership_role: 'received' });

    const params = mockGet.mock.calls[0][1].params as URLSearchParams;
    expect(params.get('item_id')).toBe('item-123');
    expect(params.get('ownership_role')).toBe('received');
  });
});

/** An axios error as the API answers a refusal: problem details. */
function problem(status: number, error: string, extra: Record<string, unknown> = {}) {
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { type: `https://errors/${error.toLowerCase()}`, title: 'x', status, code: error.toLowerCase(), error, message: `${error} message`, ...extra },
  });
}

const PAYLOAD: PerformActionPayload = {
  action_type: 'connect',
  source_item: { item_network: 'blue_dot', item_domain: 'seeker', item_type: 'profile_1.0', item_id: 'src-1' },
  target_item: { item_network: 'blue_dot', item_domain: 'provider', item_type: 'profile_1.0', item_id: 'tgt-1', item_instance_url: 'https://peer.example' },
  requirements_snapshot: {},
};

const CREATED = { action_id: 'a1', action_type: 'connect', action_status: 'created', update_count: 0, source_item_id: 'src-1', target_item_id: 'tgt-1' };

describe('fetchMyActions: GET /actions with a cursor', () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it('reads /api/v1/actions, defaulting ownership_role to "all", and returns the page as sent', async () => {
    const page: FetchMyActionsResponse = { data: [], next_cursor: 'c2', total: 3, counts: { all: 3, needs_response: 1, ready_to_export: 0, sent: 2 } };
    mockGet.mockResolvedValue({ data: page });
    const controller = new AbortController();

    const res = await fetchMyActions({}, controller.signal);

    expect(mockGet.mock.calls[0][0]).toBe('/api/v1/actions');
    expect((mockGet.mock.calls[0][1].params as URLSearchParams).toString()).toBe('ownership_role=all');
    expect(mockGet.mock.calls[0][1].signal).toBe(controller.signal);
    expect(res).toBe(page);
  });

  it('sends limit, cursor, every include and the item filters; never an offset', async () => {
    mockGet.mockResolvedValue({ data: emptyResponse });

    await fetchMyActions({
      ownership_role: 'received',
      item_ids: ['p1', 'p2'],
      q: '  asha ',
      include: ['counts', 'column_fields', 'total'],
      limit: 25,
      cursor: 'opaque==',
    });

    const params = mockGet.mock.calls[0][1].params as URLSearchParams;
    expect(params.getAll('item_ids')).toEqual(['p1', 'p2']);
    expect(params.get('q')).toBe('asha');
    expect(params.getAll('include')).toEqual(['counts', 'column_fields', 'total']);
    expect(params.get('limit')).toBe('25');
    expect(params.get('cursor')).toBe('opaque==');
    expect(params.has('offset')).toBe(false);
  });
});

describe('performAction: POST /actions with one object', () => {
  beforeEach(() => {
    mockPost.mockReset();
  });

  it('posts the bare action and returns the 201 body', async () => {
    mockPost.mockResolvedValue({ status: 201, data: CREATED });

    await expect(performAction(PAYLOAD)).resolves.toEqual(CREATED);

    expect(mockPost).toHaveBeenCalledWith('/api/v1/actions', PAYLOAD);
    expect('acting_as_user_id' in mockPost.mock.calls[0][1]).toBe(false);
  });

  it('adds guardian_otp only when resubmitting with a code, without changing the payload', async () => {
    mockPost.mockResolvedValue({ status: 201, data: CREATED });

    await performAction(PAYLOAD, 'https://source.example', '123456');

    expect(mockPost).toHaveBeenCalledWith('/api/v1/actions', { ...PAYLOAD, guardian_otp: '123456' });
    expect('guardian_otp' in PAYLOAD).toBe(false);
  });

  it('turns a problem into a BulkSingleError with the upper-case code, the status and the guardian contact', async () => {
    mockPost.mockRejectedValue(problem(422, 'GUARDIAN_OTP_REQUIRED', { sent_to: 'g***@x.org' }));

    const err = await performAction(PAYLOAD).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BulkSingleError);
    expect(err).toMatchObject({ code: 'GUARDIAN_OTP_REQUIRED', message: 'GUARDIAN_OTP_REQUIRED message' });
    expect((err as BulkSingleError).response.status).toBe(422);
    expect(guardianOtpErrorFromThrown(err)).toBe('GUARDIAN_OTP_REQUIRED');
    expect(guardianSentToFromThrown(err)).toBe('g***@x.org');
  });

  it('reads the code from `code` when a problem has no `error` alias', async () => {
    const err = problem(403, 'MINOR_ACTION_CHANNEL_BLOCKED');
    delete (err.response!.data as Record<string, unknown>).error;
    mockPost.mockRejectedValue(err);

    await expect(performAction(PAYLOAD)).rejects.toMatchObject({ code: 'MINOR_ACTION_CHANNEL_BLOCKED' });
  });

  it('maps errors[] on requirements_snapshot to the form fields', async () => {
    mockPost.mockRejectedValue(
      problem(422, 'REQUIREMENTS_INVALID', {
        errors: [
          { pointer: '/requirements_snapshot/cover_note', detail: 'Please write at least 10 characters' },
          { pointer: '/requirements_snapshot/address/city', detail: 'Required' },
          { pointer: '/target_item', detail: 'ignored' },
        ],
      }),
    );

    const err = await performAction(PAYLOAD).catch((e: unknown) => e);

    expect((err as BulkSingleError).response.data.fields).toEqual({
      cover_note: 'Please write at least 10 characters',
      'address.city': 'Required',
    });
  });

  it('skips errors[] entries that are not pointer/detail pairs, and leaves fields unset when none fit', async () => {
    mockPost.mockRejectedValueOnce(
      problem(422, 'REQUIREMENTS_INVALID', {
        errors: [null, { pointer: '/requirements_snapshot/a' }, { pointer: 3, detail: 'x' }],
      }),
    );
    const err = await performAction(PAYLOAD).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BulkSingleError);
    expect((err as BulkSingleError).response.data.fields).toBeUndefined();

    mockPost.mockRejectedValueOnce(problem(422, 'REQUIREMENTS_INVALID', { errors: 'not a list' }));
    const err2 = await performAction(PAYLOAD).catch((e: unknown) => e);
    expect((err2 as BulkSingleError).response.data.fields).toBeUndefined();
  });

  it('says "Request failed" when a problem carries no message', async () => {
    mockPost.mockRejectedValue(problem(409, 'ACTION_EXISTS', { message: undefined }));

    await expect(performAction(PAYLOAD)).rejects.toMatchObject({ code: 'ACTION_EXISTS', message: 'Request failed' });
  });

  it('rethrows an HTTP failure with no body untouched', async () => {
    const empty = new AxiosError('Request failed', 'ERR_BAD_RESPONSE', undefined, undefined, {
      status: 500,
      statusText: '',
      headers: {},
      config: { headers: new AxiosHeaders() },
      data: null,
    });
    mockPost.mockRejectedValue(empty);

    await expect(performAction(PAYLOAD)).rejects.toBe(empty);
  });

  it('rethrows a failure that is not an action problem untouched', async () => {
    const unauthorized = new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
      status: 401,
      statusText: '',
      headers: {},
      config: { headers: new AxiosHeaders() },
      data: { error: 'UNAUTHORIZED', message: 'no session' },
    });
    mockPost.mockRejectedValueOnce(unauthorized);
    await expect(performAction(PAYLOAD)).rejects.toBe(unauthorized);

    const offline = new AxiosError('Network Error', 'ERR_NETWORK');
    mockPost.mockRejectedValueOnce(offline);
    await expect(performAction(PAYLOAD)).rejects.toBe(offline);
  });
});

describe('performActionsBulk: POST /actions with an array', () => {
  beforeEach(() => {
    mockPost.mockReset();
  });

  it('posts the array to /actions and returns every entry, partial failures included', async () => {
    const env = {
      results: [
        { index: 0, status: 'success', ...CREATED },
        { index: 1, status: 'error', error: 'PAIR_CAP_REACHED', code: 'pair_cap_reached', message: 'too many' },
      ],
      summary: { total: 2, succeeded: 1, failed: 1 },
    };
    mockPost.mockResolvedValue({ status: 200, data: env });

    await expect(performActionsBulk([PAYLOAD, PAYLOAD])).resolves.toEqual(env);
    expect(mockPost).toHaveBeenCalledWith('/api/v1/actions', [PAYLOAD, PAYLOAD]);
  });

  it('stamps ONE guardian OTP onto every entry of the batch', async () => {
    mockPost.mockResolvedValue({ status: 200, data: { results: [], summary: { total: 0, succeeded: 0, failed: 0 } } });

    await performActionsBulk([PAYLOAD, PAYLOAD], undefined, '424242');

    expect(mockPost.mock.calls[0][1]).toEqual([
      { ...PAYLOAD, guardian_otp: '424242' },
      { ...PAYLOAD, guardian_otp: '424242' },
    ]);
  });
});

describe('status changes: POST /actions/{id}/status and /actions/status-changes', () => {
  beforeEach(() => {
    mockPost.mockReset();
  });

  it('updateActionStatus puts the id in the path and the change in the body', async () => {
    const changed = { action_id: 'a1', action_type: 'connect', action_status: 'accepted', update_count: 1 };
    mockPost.mockResolvedValue({ status: 200, data: changed });

    await expect(updateActionStatus({ action_id: 'a1', action_status: 'accepted', remarks: 'ok' })).resolves.toEqual(changed);

    expect(mockPost).toHaveBeenCalledWith('/api/v1/actions/a1/status', { action_status: 'accepted', remarks: 'ok' });
  });

  it('updateActionStatus resubmits with guardian_otp, and throws the problem code', async () => {
    mockPost.mockRejectedValue(problem(409, 'INVALID_STATUS_TRANSITION'));

    await expect(updateActionStatus({ action_id: 'a1', action_status: 'accepted' }, '999111')).rejects.toMatchObject({
      code: 'INVALID_STATUS_TRANSITION',
    });
    expect(mockPost).toHaveBeenCalledWith('/api/v1/actions/a1/status', { action_status: 'accepted', guardian_otp: '999111' });
  });

  it('updateActionStatusBulk posts every entry, with action_id, to /actions/status-changes', async () => {
    const env = {
      results: [
        { index: 0, status: 'success', action_id: 'a1', action_type: 'connect', action_status: 'accepted', update_count: 1 },
        { index: 1, status: 'error', error: 'GUARDIAN_OTP_INVALID', code: 'guardian_otp_invalid', message: 'Incorrect code' },
      ],
      summary: { total: 2, succeeded: 1, failed: 1 },
    };
    mockPost.mockResolvedValue({ status: 200, data: env });

    const res = await updateActionStatusBulk(
      [
        { action_id: 'a1', action_status: 'accepted' },
        { action_id: 'a2', action_status: 'accepted' },
      ],
      '000000',
    );

    expect(mockPost).toHaveBeenCalledWith('/api/v1/actions/status-changes', [
      { action_id: 'a1', action_status: 'accepted', guardian_otp: '000000' },
      { action_id: 'a2', action_status: 'accepted', guardian_otp: '000000' },
    ]);
    expect(res).toEqual(env);
    expect(guardianOtpErrorOf(res.results[1])).toBe('GUARDIAN_OTP_INVALID');
  });
});

describe('guardian OTP codes', () => {
  it('reads `code` first, then the `error` alias, and maps the profile-consent spellings', () => {
    expect(guardianOtpErrorOf({ code: 'guardian_otp_throttled' })).toBe('GUARDIAN_OTP_THROTTLED');
    expect(guardianOtpErrorOf({ code: 'guardian_otp_required', error: 'SOMETHING_ELSE' })).toBe('GUARDIAN_OTP_REQUIRED');
    expect(guardianOtpErrorOf({ error: 'GUARDIAN_OTP_RATE_LIMITED' })).toBe('GUARDIAN_OTP_RATE_LIMITED');
    expect(guardianOtpErrorOf({ error: 'INVALID_OTP' })).toBe('GUARDIAN_OTP_INVALID');
    expect(guardianOtpErrorOf({ code: 'otp_verify_throttled' })).toBe('GUARDIAN_OTP_THROTTLED');
    expect(guardianOtpErrorOf({ code: 'pair_cap_reached' })).toBeNull();
    expect(guardianOtpErrorOf({})).toBeNull();
    expect(guardianOtpErrorOf(undefined)).toBeNull();
  });

  it('a child-session 428 is not a body guardian code: its message is shown instead', () => {
    expect(guardianOtpErrorFromThrown(problem(428, 'GUARDIAN_OTP_REQUIRED'))).toBeNull();
    expect(guardianOtpErrorFromThrown(problem(422, 'GUARDIAN_OTP_REQUIRED'))).toBe('GUARDIAN_OTP_REQUIRED');
    expect(guardianOtpErrorFromThrown(new Error('network down'))).toBeNull();
    expect(guardianOtpErrorFromThrown(null)).toBeNull();
  });
});

describe('getActionContactDetails: GET /actions/{id}?reveal=contact', () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  const ITEM = { item_id: 'tgt-1', item_network: 'blue_dot', item_domain: 'provider', item_type: 'profile_1.0', item_state: { phone: '+911234567890' } };

  it('reads the contact part of the action, never cached', async () => {
    mockGet.mockResolvedValue({ data: { action_id: 'a1', contact: { revealed: true, item: ITEM } } });

    await expect(getActionContactDetails('a1')).resolves.toEqual({ revealed: true, item: ITEM });

    expect(mockGet.mock.calls[0][0]).toBe('/api/v1/actions/a1');
    expect((mockGet.mock.calls[0][1].params as URLSearchParams).toString()).toBe('reveal=contact');
    expect(mockGet.mock.calls[0][1].headers).toEqual({ 'Cache-Control': 'no-store' });
  });

  it('passes a masked view through with its reason', async () => {
    mockGet.mockResolvedValue({ data: { contact: { revealed: false, reveal_blocked_reason: 'other', item: ITEM } } });

    await expect(getActionContactDetails('a1')).resolves.toMatchObject({ revealed: false, reveal_blocked_reason: 'other' });
  });

  it('a refusal at this status throws CONTACT_NOT_REVEALABLE with its status', async () => {
    mockGet.mockRejectedValue(problem(403, 'CONTACT_NOT_REVEALABLE'));

    await expect(getActionContactDetails('a1')).rejects.toMatchObject({
      code: 'CONTACT_NOT_REVEALABLE',
      status: 403,
      message: 'CONTACT_NOT_REVEALABLE message',
    });
  });

  it('falls back to INTERNAL_SERVER_ERROR and "HTTP error <status>" when the body says nothing', async () => {
    mockGet.mockRejectedValue(
      new AxiosError('boom', 'ERR_BAD_RESPONSE', undefined, undefined, {
        status: 502,
        statusText: '',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: {},
      }),
    );

    await expect(getActionContactDetails('a1')).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      status: 502,
      message: 'HTTP error 502',
    });
  });

  it('throws when the read comes back without a contact part', async () => {
    mockGet.mockResolvedValue({ data: { action_id: 'a1' } });

    await expect(getActionContactDetails('a1')).rejects.toThrow('The action read came back without its contact.');
  });

  it('reads a failure with no body as INTERNAL_SERVER_ERROR', async () => {
    mockGet.mockRejectedValue(
      new AxiosError('boom', 'ERR_BAD_RESPONSE', undefined, undefined, {
        status: 503,
        statusText: '',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: null,
      }),
    );

    await expect(getActionContactDetails('a1')).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      status: 503,
      message: 'HTTP error 503',
    });
  });

  it('rethrows a non-HTTP failure untouched', async () => {
    const boom = new Error('socket hang up');
    mockGet.mockRejectedValue(boom);

    await expect(getActionContactDetails('a1')).rejects.toBe(boom);
  });
});
