import { describe, it, expect, vi } from 'vitest';

type ClientResponse = { data: unknown; headers?: Record<string, unknown> };
type Config = { params?: URLSearchParams; signal?: AbortSignal; headers?: Record<string, string> };

// Each case re-imports `item-api` against a stubbed `createApiClient`, because
// the module builds its client once at import time.
async function loadItemApi() {
  vi.resetModules();
  const post = vi.fn<(url: string, body?: unknown, config?: Config) => Promise<ClientResponse>>();
  const patch = vi.fn<(url: string, body?: unknown, config?: Config) => Promise<ClientResponse>>();
  const get = vi.fn<(url: string, config?: Config) => Promise<ClientResponse>>();
  vi.doMock('@/lib/api-client', () => ({
    createApiClient: () => ({ post, patch, get }),
  }));
  const api = await import('@/lib/item-api');
  return { api, post, patch, get };
}

const item = (id: string, version = 1) => ({
  item_id: id,
  item_network: 'blue_dot',
  item_domain: 'student',
  item_type: 'profile_1.0',
  item_instance_url: null,
  item_schema_url: null,
  item_state: { name: 'Ada' },
  item_locations: [],
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
  lifecycle_status: 'live',
  version,
});

describe('createItem', () => {
  it('posts to /items and returns the bare item', async () => {
    const { api, post } = await loadItemApi();
    post.mockResolvedValue({ data: item('new-1') });

    const payload = {
      item_network: 'blue_dot',
      item_domain: 'student',
      item_type: 'profile_1.0',
      item_state: { name: 'Ada' },
      item_locations: [{ lat: 12.9, lng: 77.6, label: 'Bengaluru' }],
      consent: { category: 'profile_creation' as const, version: 2, brand: null },
    };
    const result = await api.createItem(payload);

    expect(post).toHaveBeenCalledWith('/api/v1/items', payload);
    expect(result.item_id).toBe('new-1');
    expect(result.lifecycle_status).toBe('live');
  });
});

describe('fetchItems', () => {
  it('lists the owner items by network, domain and type, with no owner flag', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({ data: { data: [] } });

    await api.fetchItems({ item_network: 'blue_dot', item_domain: 'student', item_type: 'profile_1.0' });

    expect(get.mock.calls[0]![0]).toBe('/api/v1/items');
    expect(get.mock.calls[0]![1]?.params?.toString()).toBe(
      'item_network=blue_dot&item_domain=student&item_type=profile_1.0',
    );
  });

  it('serialises the optional filters as comma lists, and forwards the abort signal', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({ data: { data: [item('i-1')], next_cursor: 'c2' } });
    const controller = new AbortController();

    const res = await api.fetchItems(
      {
        item_network: 'blue_dot',
        item_domain: 'student',
        item_type: 'profile_1.0',
        lifecycle_status: ['draft', 'live', 'paused', 'retired'],
        include: ['verification'],
        limit: 5,
        cursor: 'c1',
      },
      controller.signal,
    );

    const params = get.mock.calls[0]![1]?.params;
    expect(params?.get('lifecycle_status')).toBe('draft,live,paused,retired');
    expect(params?.get('include')).toBe('verification');
    expect(params?.get('limit')).toBe('5');
    expect(params?.get('cursor')).toBe('c1');
    expect(params?.has('offset')).toBe(false);
    expect(params?.has('created_by_me')).toBe(false);
    expect(params?.has('account_id')).toBe(false);
    expect(get.mock.calls[0]![1]?.signal).toBe(controller.signal);
    expect(res).toEqual({ data: [item('i-1')], next_cursor: 'c2' });
  });
});

describe('fetchItems by account', () => {
  it('scopes the list to one account and asks for the listed item ids', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({ data: { data: [] } });

    await api.fetchItems({ account_id: 'acc-1', item_id: ['i-1', 'i-2'], reveal: ['private_state'] });

    const params = get.mock.calls[0]![1]?.params;
    expect(params?.get('account_id')).toBe('acc-1');
    expect(params?.get('item_id')).toBe('i-1,i-2');
    expect(params?.get('reveal')).toBe('private_state');
  });

  it('drops empty list filters instead of sending an empty value', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({ data: { data: [] } });

    await api.fetchItems({ item_id: [], lifecycle_status: [], include: [] });

    expect(get.mock.calls[0]![1]?.params?.toString()).toBe('');
  });
});

describe('fetchAllItems', () => {
  it('follows next_cursor until the last page, 100 at a time', async () => {
    const { api, get } = await loadItemApi();
    get
      .mockResolvedValueOnce({ data: { data: [item('a'), item('b')], next_cursor: 'c1' } })
      .mockResolvedValueOnce({ data: { data: [item('c')], next_cursor: 'c2' } })
      .mockResolvedValueOnce({ data: { data: [] } });

    const all = await api.fetchAllItems({
      item_network: 'blue_dot',
      item_domain: 'student',
      item_type: 'profile_1.0',
    });

    expect(all.map((i) => i.item_id)).toEqual(['a', 'b', 'c']);
    expect(get).toHaveBeenCalledTimes(3);
    const pages = get.mock.calls.map((c) => c[1]?.params);
    expect(pages.map((p) => p?.get('limit'))).toEqual(['100', '100', '100']);
    expect(pages.map((p) => p?.get('cursor'))).toEqual([null, 'c1', 'c2']);
  });

  it('stops on a page with no next_cursor', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValueOnce({ data: { data: [item('a')] } });

    const all = await api.fetchAllItems({ item_network: 'blue_dot', item_domain: 'student' });

    expect(all.map((i) => i.item_id)).toEqual(['a']);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('stops when the server hands back a cursor it already gave', async () => {
    const { api, get } = await loadItemApi();
    get
      .mockResolvedValueOnce({ data: { data: [item('a')], next_cursor: 'c1' } })
      .mockResolvedValueOnce({ data: { data: [item('b')], next_cursor: 'c2' } })
      .mockResolvedValue({ data: { data: [item('b')], next_cursor: 'c1' } });

    const all = await api.fetchAllItems({ item_network: 'blue_dot' });

    expect(get).toHaveBeenCalledTimes(3);
    expect(all.map((i) => i.item_id)).toEqual(['a', 'b', 'b']);
  });

  it('keeps the pages already read when a later page fails', async () => {
    const { api, get } = await loadItemApi();
    get
      .mockResolvedValueOnce({ data: { data: [item('a'), item('b')], next_cursor: 'c1' } })
      .mockRejectedValueOnce(new Error('page 2 failed'));

    const all = await api.fetchAllItems({ item_network: 'blue_dot' });

    expect(all.map((i) => i.item_id)).toEqual(['a', 'b']);
  });

  it('throws when the first page fails', async () => {
    const { api, get } = await loadItemApi();
    get.mockRejectedValueOnce(new Error('page 1 failed'));

    await expect(api.fetchAllItems({ item_network: 'blue_dot' })).rejects.toThrow('page 1 failed');
  });

  it('throws when a later page fails because the read was cancelled', async () => {
    const { api, get } = await loadItemApi();
    const controller = new AbortController();
    get
      .mockResolvedValueOnce({ data: { data: [item('a')], next_cursor: 'c1' } })
      .mockImplementationOnce(async () => {
        controller.abort();
        throw new Error('canceled');
      });

    await expect(api.fetchAllItems({ item_network: 'blue_dot' }, controller.signal)).rejects.toThrow('canceled');
  });

  it('stops after a fixed number of pages even if every cursor is new', async () => {
    const { api, get } = await loadItemApi();
    let n = 0;
    get.mockImplementation(async () => ({ data: { data: [item(`i${n}`)], next_cursor: `c${++n}` } }));

    await api.fetchAllItems({ item_network: 'blue_dot' });

    expect(get).toHaveBeenCalledTimes(api.FETCH_ALL_MAX_PAGES);
  });
});

describe('getItem', () => {
  it('reads one item by id and keeps the ETag the server sent', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({ data: item('i-1', 4), headers: { etag: '"4-0a1b2c3d"' } });

    const res = await api.getItem('i-1');

    expect(get.mock.calls[0]![0]).toBe('/api/v1/items/i-1');
    expect(res).toEqual({ ...item('i-1', 4), etag: '"4-0a1b2c3d"' });
  });

  it('asks for the includes as a comma list', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({ data: item('i-1', 4), headers: {} });

    await api.getItem('i-1', { include: ['verification'] });

    expect(get.mock.calls[0]![1]?.params?.get('include')).toBe('verification');
  });

  it('falls back to the item version when no ETag is readable', async () => {
    // A read with `include` carries no ETag, and a cross-origin response hides
    // it unless the API exposes the header; the write routes accept "<version>".
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({ data: item('i-1', 7), headers: {} });

    const res = await api.getItem('i-1');

    expect(res?.etag).toBe('"7"');
  });

  it('refuses to hand back an item it could not tag: no ETag and no version', async () => {
    // A made-up "0" would answer every save with 412, again after each reload.
    const { api, get } = await loadItemApi();
    const { version: _dropped, ...untagged } = item('i-1');
    get.mockResolvedValue({ data: untagged, headers: {} });

    await expect(api.getItem('i-1')).rejects.toThrow(/no ETag and no version/);
  });

  it('answers null for an item the caller cannot see (404)', async () => {
    const { api, get } = await loadItemApi();
    get.mockRejectedValue({ response: { status: 404, data: { error: 'ITEM_NOT_FOUND', code: 'item_not_found' } } });

    await expect(api.getItem('i-1')).resolves.toBeNull();
  });

  it('rethrows any other failure', async () => {
    const { api, get } = await loadItemApi();
    const err = { response: { status: 500, data: {} } };
    get.mockRejectedValue(err);

    await expect(api.getItem('i-1')).rejects.toBe(err);
  });
});

describe('updateItem', () => {
  it('sends a merge patch with If-Match and returns the bare item', async () => {
    const { api, patch } = await loadItemApi();
    patch.mockResolvedValue({ data: item('i-1', 5) });

    const result = await api.updateItem('i-1', { item_state: { name: 'Ada B' } }, '"4"');

    expect(patch).toHaveBeenCalledWith(
      '/api/v1/items/i-1',
      { item_state: { name: 'Ada B' } },
      { headers: { 'Content-Type': 'application/merge-patch+json', 'If-Match': '"4"' } },
    );
    expect(result.version).toBe(5);
  });
});

describe('setItemLifecycle', () => {
  it('posts the action to the item lifecycle sub-resource', async () => {
    const { api, post } = await loadItemApi();
    post.mockResolvedValue({ data: { ...item('i-1'), lifecycle_status: 'retired' } });

    const result = await api.setItemLifecycle('i-1', 'retire');

    expect(post).toHaveBeenCalledWith('/api/v1/items/i-1/lifecycle', { action: 'retire' });
    expect(result.lifecycle_status).toBe('retired');
  });
});

describe('owner verification view', () => {
  const verifiedBlock = (extra: Record<string, unknown>) => ({
    status: 'verified',
    verified_by: 'org-1',
    verified_at: '2026-12-01T00:00:00.000Z',
    required: ['name'],
    optional: ['skill', 'phone'],
    missing_required: [],
    changed_fields: [],
    fields_to_check_again: [],
    ...extra,
  });

  it('ticks what was signed, not what the current settings would sign', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({
      data: {
        ...item('i-1'),
        verification: verifiedBlock({
          verified_fields: ['name'],
          // `phone` was added to the settings after the signature: not verified.
          to_sign: { attributes: { name: { hash: 'h1', required: true }, phone: { hash: 'h2', required: false } } },
        }),
      },
      headers: {},
    });

    const res = await api.getItem('i-1', { include: ['verification'], reveal: ['private_state'] });

    // Who verified and when stay off the owner view, as on the old owner read.
    expect(res?.verification).toEqual({ status: 'verified', verified_fields: ['name'], pending_recheck: [], missing_required: [] });
    expect(get.mock.calls[0]![1]?.params?.get('reveal')).toBe('private_state');
  });

  it('keeps the signed ticks on a verified profile with nothing to sign now', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({
      data: { ...item('i-1'), verification: verifiedBlock({ verified_fields: ['name', 'skill'], to_sign: null }) },
      headers: {},
    });

    const res = await api.getItem('i-1', { include: ['verification'], reveal: ['private_state'] });

    expect(res?.verification).toEqual({ status: 'verified', verified_fields: ['name', 'skill'], pending_recheck: [], missing_required: [] });
  });

  it('keeps only the status when the block carries no field detail', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({
      data: { data: [{ ...item('i-1'), verification: { status: 'pending', verified_by: null, verified_at: null } }] },
    });

    const res = await api.fetchItems({ include: ['verification'] });

    expect(res.data[0]!.verification).toEqual({ status: 'pending', verified_fields: [], pending_recheck: [], missing_required: [] });
  });

  it('shows a verified profile with no field detail as verified with no ticks', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({ data: { ...item('i-1'), verification: { status: 'verified' } }, headers: {} });

    const res = await api.getItem('i-1', { include: ['verification'] });

    expect(res?.verification).toEqual({ status: 'verified', verified_fields: [], pending_recheck: [], missing_required: [] });
  });

  it('keeps part-way ticks, details sent back and empty required details on a pending profile', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({
      data: {
        ...item('i-1'),
        verification: {
          status: 'pending',
          verified_by: null,
          verified_at: null,
          verified_fields: ['name'],
          pending_recheck: ['phone'],
          missing_required: ['skill'],
        },
      },
      headers: {},
    });

    const res = await api.getItem('i-1', { include: ['verification'], reveal: ['private_state'] });

    expect(res?.verification).toEqual({ status: 'pending', verified_fields: ['name'], pending_recheck: ['phone'], missing_required: ['skill'] });
  });

  it('falls back to the row ticks when the block carries only the status', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({ data: { ...item('i-1'), verified_fields: ['name'], verification: { status: 'pending' } }, headers: {} });

    const res = await api.getItem('i-1', { include: ['verification'] });

    expect(res?.verification?.verified_fields).toEqual(['name']);
  });

  it('leaves an item without a verification block untouched', async () => {
    const { api, get } = await loadItemApi();
    get.mockResolvedValue({ data: { data: [item('i-1')] } });

    const res = await api.fetchItems({});

    expect(res.data[0]).toEqual(item('i-1'));
    expect(res.data[0]).not.toHaveProperty('verification');
  });
});
