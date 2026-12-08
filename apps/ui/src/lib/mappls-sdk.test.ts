import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { loadMapplsSdk, loadMapplsSearchPlugin } from './mappls-sdk';

/** Scripts the loaders added; captured instead of letting jsdom fetch them. */
let added: HTMLScriptElement[] = [];

/** Simulates the browser finishing the last added script, which sets `globals` on `window.mappls`. */
function finishLastScript(globals: Record<string, unknown>) {
  const w = window as unknown as { mappls?: Record<string, unknown> };
  w.mappls = { ...(w.mappls ?? {}), ...globals };
  added[added.length - 1].onload?.(new Event('load'));
}

beforeEach(() => {
  added = [];
  vi.spyOn(document.head, 'appendChild').mockImplementation(<T extends Node>(node: T) => {
    added.push(node as unknown as HTMLScriptElement);
    return node;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (window as unknown as { mappls?: unknown }).mappls;
});

describe('Mappls script loaders', () => {
  it('still loads the map SDK after the search plugin set the mappls global', async () => {
    const plugin = loadMapplsSearchPlugin('web-key-1');
    finishLastScript({ search: function Search() {} });
    await plugin;

    const map = loadMapplsSdk('web-key-1');
    expect(added).toHaveLength(2);
    expect(added[1].src).toContain('/map/sdk/web?');
    finishLastScript({ Map: function MapCtor() {} });
    expect(typeof (await map).Map).toBe('function');
  });

  it('adds each script once for concurrent callers', () => {
    void loadMapplsSearchPlugin('web-key-2');
    void loadMapplsSearchPlugin('web-key-2');
    expect(added).toHaveLength(1);
    expect(added[0].src).toContain('libraries=search,getPinDetails');
  });

  it('rejects when the script fails to load, and retries on the next call', async () => {
    const plugin = loadMapplsSearchPlugin('bad-key');
    added[0].onerror?.(new Event('error'));
    await expect(plugin).rejects.toThrow(/failed to load/);
    void loadMapplsSearchPlugin('bad-key');
    expect(added).toHaveLength(2);
  });
});
