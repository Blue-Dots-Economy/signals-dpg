import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import * as rt from '@/lib/runtime-env';
import type { MapMarker } from '@/engine/types';
import { LOADED_DEADLINE_MS, mapplsStyleFor } from '../mappls-provider';

const theme = vi.hoisted(() => ({ resolved: 'light' as 'light' | 'dark' }));
vi.mock('@/theme/mode-provider', () => ({ useThemeMode: () => ({ mode: theme.resolved, resolved: theme.resolved }) }));
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));

type Handler = (e: { originalEvent?: Event }) => void;

/** Stand-in for the Mappls Web SDK, shaped like the real v3 objects. */
class FakeMap {
  static last: FakeMap | null = null;
  handlers = new Map<string, Set<Handler>>();
  center = { lat: 0, lng: 0 };
  zoom = 0;
  easeTo = vi.fn((o: { center: [number, number]; zoom?: number }) => {
    this.center = { lat: o.center[1], lng: o.center[0] };
    if (o.zoom !== undefined) this.zoom = o.zoom;
  });
  remove = vi.fn();
  constructor(
    public container: HTMLElement,
    public opts: { center: { lat: number; lng: number }; zoom: number; clickableIcons?: boolean },
  ) {
    this.center = opts.center;
    this.zoom = opts.zoom;
    FakeMap.last = this;
    // Like the real SDK: a container without an id gives a map object with no methods.
    if (!container.id) Object.setPrototypeOf(this, Object.prototype);
  }
  loaded() {
    return true;
  }
  getCenter() {
    return this.center;
  }
  getZoom() {
    return this.zoom;
  }
  getBounds() {
    const { lat, lng } = this.center;
    return { getNorthEast: () => ({ lat: lat + 1, lng: lng + 1 }), getSouthWest: () => ({ lat: lat - 1, lng: lng - 1 }) };
  }
  getContainer() {
    return this.container;
  }
  jumpTo() {}
  panBy = vi.fn();
  resize = vi.fn();
  on(event: string, h: Handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(h);
  }
  off(event: string, h: Handler) {
    this.handlers.get(event)?.delete(h);
  }
  fire(event: string, e: { originalEvent?: Event } = {}) {
    this.handlers.get(event)?.forEach((h) => h(e));
  }
}

class FakeMarker {
  el = document.createElement('div');
  constructor(opts: { map: FakeMap }) {
    this.el.className = 'maplibregl-marker';
    opts.map.container.appendChild(this.el);
  }
  getElement() {
    return this.el;
  }
  setZIndex(z: number) {
    this.el.style.zIndex = String(z);
  }
  remove() {
    this.el.remove();
  }
}

let env: Record<string, string | undefined> = {};

const marker = (id: string, lat: number, lng: number): MapMarker => ({
  id,
  lat,
  lng,
  label: `Item ${id}`,
  data: {},
  precision: 'exact',
  domain: 'job',
});

async function renderMap(props: Partial<Parameters<typeof import('../mappls-provider').MapplsMapProvider>[0]> = {}) {
  const { MapplsMapProvider } = await import('../mappls-provider');
  return render(
    <MapplsMapProvider center={[12.97, 77.59]} zoom={12} markers={[]} {...props} />,
  );
}

beforeEach(() => {
  env = { VITE_MAP_PROVIDER: 'mappls', VITE_MAP_PROVIDER_API_KEY: 'web-key' };
  vi.spyOn(rt, 'getRuntimeEnv').mockImplementation((key) => env[String(key)]);
  (window as unknown as { mappls: unknown }).mappls = { Map: FakeMap, Marker: FakeMarker };
  FakeMap.last = null;
});

afterEach(() => {
  theme.resolved = 'light';
  vi.restoreAllMocks();
  delete (window as unknown as { mappls?: unknown }).mappls;
});

describe('MapplsMapProvider', () => {
  it('shows the not-configured notice without a browser key', async () => {
    env = { VITE_MAP_PROVIDER: 'mappls' };
    await renderMap();
    expect(screen.getByText('Mappls map not configured.')).toBeTruthy();
    expect(screen.getByText(/VITE_MAP_PROVIDER_API_KEY/)).toBeTruthy();
  });

  it('creates the map at the given centre and draws a pin per marker', async () => {
    await renderMap({ markers: [marker('a', 12.97, 77.59)] });
    await waitFor(() => expect(FakeMap.last).not.toBeNull());
    expect(FakeMap.last!.center).toEqual({ lat: 12.97, lng: 77.59 });
    // MapLibre zoom is one below the 256 px-tile zoom the page passes.
    expect(FakeMap.last!.zoom).toBe(11);
    expect(FakeMap.last!.opts.clickableIcons).toBe(false);
    await waitFor(() => expect(screen.getByTitle('Item a')).toBeTruthy());
  });

  it('opens the popup on a pin click, and an empty-map click closes it', async () => {
    const onMarkerClick = vi.fn();
    await renderMap({ markers: [marker('a', 12.97, 77.59)], onMarkerClick, renderPopup: (m) => <div>popup {m.id}</div> });
    const pin = await screen.findByTitle('Item a');
    fireEvent.click(pin);
    expect(onMarkerClick).toHaveBeenCalledWith('a');
    expect(await screen.findByText('popup a')).toBeTruthy();

    act(() => FakeMap.last!.fire('click', { originalEvent: { target: pin } as unknown as Event }));
    expect(screen.getByText('popup a')).toBeTruthy();

    act(() => FakeMap.last!.fire('click', { originalEvent: { target: FakeMap.last!.container } as unknown as Event }));
    await waitFor(() => expect(screen.queryByText('popup a')).toBeNull());
  });

  it('reports the viewport on load and after movement stops', async () => {
    const onViewportChange = vi.fn();
    await renderMap({ onViewportChange });
    await waitFor(() => expect(onViewportChange).toHaveBeenCalledTimes(1));
    expect(onViewportChange.mock.calls[0][0]).toMatchObject({ lat: 12.97, lng: 77.59, zoom: 12 });
  });

  it('flies to the centre when initialViewSet and the focus nonce changes', async () => {
    const view = await renderMap({ initialViewSet: true, focusNonce: 1 });
    await waitFor(() => expect(FakeMap.last).not.toBeNull());
    const { MapplsMapProvider } = await import('../mappls-provider');
    view.rerender(<MapplsMapProvider center={[12.97, 77.59]} zoom={12} markers={[]} initialViewSet focusNonce={2} />);
    await waitFor(() => expect(FakeMap.last!.easeTo).toHaveBeenCalledWith({ center: [77.59, 12.97], zoom: 11 }));
  });

  it('pans the map so an open card near the top edge is fully visible', async () => {
    await renderMap({ markers: [marker('a', 12.97, 77.59)], renderPopup: (m) => <div data-testid="card">popup {m.id}</div> });
    const pin = await screen.findByTitle('Item a');
    vi.spyOn(FakeMap.last!.container, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 600 } as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: 20, bottom: 300 } as DOMRect);
    fireEvent.click(pin);
    await waitFor(() => expect(FakeMap.last!.panBy).toHaveBeenCalledWith([0, -96]));
  });

  it('zooms into a cluster on click', async () => {
    const markers = [marker('a', 12.97, 77.59), marker('b', 12.9701, 77.5901), marker('c', 12.9702, 77.5902)];
    await renderMap({ markers, zoom: 3 });
    await waitFor(() => expect(FakeMap.last).not.toBeNull());
    act(() => {
      FakeMap.last!.zoom = 3;
      FakeMap.last!.fire('moveend');
    });
    const bubble = await screen.findByTitle('3');
    fireEvent.click(bubble);
    expect(FakeMap.last!.easeTo).toHaveBeenCalledWith(
      expect.objectContaining({ center: [expect.any(Number), expect.any(Number)], zoom: expect.any(Number) }),
    );
  });

  it('draws the "You are here" marker', async () => {
    await renderMap({ selfLocation: { lat: 12.97, lng: 77.59 } });
    await waitFor(() => expect(FakeMap.last).not.toBeNull());
    await waitFor(() => expect(FakeMap.last!.container.querySelector('.maplibregl-marker')).not.toBeNull());
  });

  it('shows the not-configured notice when the SDK fails to load', async () => {
    delete (window as unknown as { mappls?: unknown }).mappls;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(document.head, 'appendChild').mockImplementation(<T extends Node>(node: T) => {
      setTimeout(() => (node as unknown as HTMLScriptElement).onerror?.(new Event('error')), 0);
      return node;
    });
    await renderMap();
    expect(await screen.findByText('Mappls map not configured.')).toBeTruthy();
  });

  it('shows the slow-load notice, not the not-configured one, when the map never finishes loading', async () => {
    vi.useFakeTimers();
    try {
      class NeverLoadedMap extends FakeMap {
        loaded() {
          return false;
        }
      }
      (window as unknown as { mappls: unknown }).mappls = { Map: NeverLoadedMap, Marker: FakeMarker };
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      await renderMap();
      await act(() => vi.advanceTimersByTimeAsync(LOADED_DEADLINE_MS - 1000));
      expect(screen.queryByText('The map is taking too long to load.')).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(screen.getByText('The map is taking too long to load.')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
      expect(screen.queryByText('Mappls map not configured.')).toBeNull();
      expect(error).toHaveBeenCalledWith(`Mappls map did not load within ${LOADED_DEADLINE_MS} ms`);
      expect(FakeMap.last!.remove).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rebuilds the map when Retry is pressed after a slow load', async () => {
    vi.useFakeTimers();
    try {
      let ready = false;
      class SlowThenReadyMap extends FakeMap {
        loaded() {
          return ready;
        }
      }
      (window as unknown as { mappls: unknown }).mappls = { Map: SlowThenReadyMap, Marker: FakeMarker };
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await renderMap();
      await act(() => vi.advanceTimersByTimeAsync(LOADED_DEADLINE_MS));
      const first = FakeMap.last;
      ready = true;
      await act(async () => {
        screen.getByRole('button', { name: 'Retry' }).click();
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(screen.queryByText('The map is taking too long to load.')).toBeNull();
      expect(FakeMap.last).not.toBe(first);
      expect(screen.getByTestId('mappls-map')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the pending popup fit on close and skips a fit for a detached card', async () => {
    const frames: Array<() => void> = [];
    const cancelFrame = vi.fn();
    const resizeCallbacks: Array<() => void> = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', cancelFrame);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          resizeCallbacks.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      await renderMap({ markers: [marker('a', 12.97, 77.59)], renderPopup: (m) => <div>popup {m.id}</div> });
      const pin = await screen.findByTitle('Item a');
      vi.spyOn(FakeMap.last!.container, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 600 } as DOMRect);
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: 20, bottom: 300 } as DOMRect);
      const before = resizeCallbacks.length;
      fireEvent.click(pin);
      await screen.findByText('popup a');
      act(() => resizeCallbacks.slice(before).forEach((cb) => cb()));
      const latest = frames.length;

      act(() => FakeMap.last!.fire('click', { originalEvent: { target: FakeMap.last!.container } as unknown as Event }));
      await waitFor(() => expect(screen.queryByText('popup a')).toBeNull());
      expect(cancelFrame).toHaveBeenLastCalledWith(latest);

      frames.forEach((fit) => fit());
      expect(FakeMap.last!.panBy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('re-measures the map when its box changes size', async () => {
    const callbacks: Array<() => void> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          callbacks.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    await renderMap();
    await waitFor(() => expect(callbacks.length).toBeGreaterThan(0));
    act(() => callbacks.forEach((cb) => cb()));
    expect(FakeMap.last!.resize).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('switches to the account night style in dark theme, and back to day', async () => {
    const setStyle = vi.fn();
    (window as unknown as { mappls: unknown }).mappls = {
      Map: FakeMap,
      Marker: FakeMarker,
      setStyle,
      getStyles: () => [{ name: 'standard-day' }, { name: 'standard-night' }],
    };
    theme.resolved = 'dark';
    const view = await renderMap();
    await waitFor(() => expect(setStyle).toHaveBeenCalledWith('standard-night'));
    theme.resolved = 'light';
    const { MapplsMapProvider } = await import('../mappls-provider');
    view.rerender(<MapplsMapProvider center={[12.97, 77.59]} zoom={12} markers={[]} />);
    await waitFor(() => expect(setStyle).toHaveBeenLastCalledWith('standard-day'));
  });

  it('applies the night style again to a re-created map', async () => {
    const setStyle = vi.fn();
    (window as unknown as { mappls: unknown }).mappls = {
      Map: FakeMap,
      Marker: FakeMarker,
      setStyle,
      getStyles: () => [{ name: 'standard-day' }, { name: 'standard-night' }],
    };
    theme.resolved = 'dark';
    const view = await renderMap();
    await waitFor(() => expect(setStyle).toHaveBeenCalledWith('standard-night'));
    const first = FakeMap.last;
    env = { ...env, VITE_MAP_PROVIDER_API_KEY: 'other-key' };
    const { MapplsMapProvider } = await import('../mappls-provider');
    view.rerender(<MapplsMapProvider center={[12.97, 77.59]} zoom={12} markers={[]} />);
    await waitFor(() => expect(FakeMap.last).not.toBe(first));
    await waitFor(() => expect(setStyle).toHaveBeenCalledTimes(2));
    expect(setStyle).toHaveBeenLastCalledWith('standard-night');
  });

  it('stays on the day style in dark theme when the account has no night style', async () => {
    const setStyle = vi.fn();
    (window as unknown as { mappls: unknown }).mappls = {
      Map: FakeMap,
      Marker: FakeMarker,
      setStyle,
      getStyles: () => [{ name: 'standard-day' }],
    };
    theme.resolved = 'dark';
    await renderMap();
    await waitFor(() => expect(FakeMap.last).not.toBeNull());
    expect(setStyle).not.toHaveBeenCalled();
  });

  it('removes the map on unmount', async () => {
    const view = await renderMap();
    await waitFor(() => expect(FakeMap.last).not.toBeNull());
    const map = FakeMap.last!;
    view.unmount();
    expect(map.remove).toHaveBeenCalled();
  });

  it('unmounts without throwing when the map never initialised', async () => {
    class BrokenMap extends FakeMap {
      remove = vi.fn(() => {
        throw new Error('map not initialised');
      });
      loaded() {
        return false;
      }
    }
    (window as unknown as { mappls: unknown }).mappls = { Map: BrokenMap, Marker: FakeMarker };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const view = await renderMap();
    await waitFor(() => expect(FakeMap.last).not.toBeNull());
    expect(() => view.unmount()).not.toThrow();
    expect(warn).toHaveBeenCalled();
  });

  it('unmounts without throwing when the map object has no remove method', async () => {
    class BareMap extends FakeMap {
      constructor(...args: ConstructorParameters<typeof FakeMap>) {
        super(...args);
        Object.defineProperty(this, 'remove', { value: undefined });
      }
      loaded() {
        return false;
      }
    }
    (window as unknown as { mappls: unknown }).mappls = { Map: BareMap, Marker: FakeMarker };
    const view = await renderMap();
    await waitFor(() => expect(FakeMap.last).not.toBeNull());
    expect(() => view.unmount()).not.toThrow();
  });
});

describe('mapplsStyleFor (Mappls <theme>-day / <theme>-night naming)', () => {
  const styles = (...names: string[]) => names.map((name) => ({ name }));
  it('uses the day style in light theme', () => {
    expect(mapplsStyleFor('light', styles('standard-day', 'standard-night'))).toBe('standard-day');
  });
  it('prefers the night pair of the day style', () => {
    expect(mapplsStyleFor('dark', styles('grey-night', 'standard-day', 'standard-night'))).toBe('standard-night');
  });
  it('falls back to any -night style', () => {
    expect(mapplsStyleFor('dark', styles('standard-day', 'grey-night'))).toBe('grey-night');
  });
  it('stays on day without a night style or a style list', () => {
    expect(mapplsStyleFor('dark', styles('standard-day', 'grey-day'))).toBe('standard-day');
    expect(mapplsStyleFor('dark', undefined)).toBe('standard-day');
  });
});
