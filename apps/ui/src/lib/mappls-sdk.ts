const MAP_SDK_URL = 'https://sdk.mappls.com/map/sdk/web?v=3.0';
// getPinDetails must be named here: without it the plugin answers with no coordinates.
const PLUGINS_URL = 'https://sdk.mappls.com/map/sdk/plugins?v=3.0&libraries=search,getPinDetails';

/** The parts of a Mappls (MapLibre-based) map this app uses. */
export interface MapplsMap {
  getCenter(): { lat: number; lng: number };
  getZoom(): number;
  getBounds(): {
    getNorthEast(): { lat: number; lng: number };
    getSouthWest(): { lat: number; lng: number };
  };
  getContainer(): HTMLElement;
  jumpTo(opts: { center: [number, number]; zoom?: number }): void;
  easeTo(opts: { center: [number, number]; zoom?: number; duration?: number }): void;
  panBy(offset: [number, number]): void;
  resize(): void;
  loaded(): boolean;
  on(event: string, handler: (e: { originalEvent?: Event }) => void): void;
  off(event: string, handler: (e: { originalEvent?: Event }) => void): void;
  remove(): void;
}

/** A Mappls marker; its element hosts the React-rendered pin. */
export interface MapplsMarker {
  getElement(): HTMLElement;
  setZIndex(z: number): void;
  remove(): void;
}

/** One place from the Mappls search plugin; it carries no coordinates. */
export interface MapplsPluginPlace {
  placeName?: string;
  placeAddress?: string;
  eLoc?: string;
}

/** What `getPinDetails` answers; `data` is `{}` for an unknown eLoc. */
export interface MapplsPinDetails {
  data?: { eloc?: string; latitude?: unknown; longitude?: unknown };
}

interface MapplsNamespace {
  /** Search plugin: called with a query string, answers through `callback`. */
  search?: (query: string, options: { region?: string }, callback: (result: unknown) => void) => unknown;
  /** Point of an eLoc, looked up with the browser (web app) key. */
  getPinDetails?: (options: { pin: string }, callback: (details: MapplsPinDetails) => void) => unknown;
  /** Map styles this account may use, e.g. `[{ name: 'standard-day' }]`. */
  getStyles?: () => unknown;
  /** Switches every map on the page to the named account style. */
  setStyle?: (name: string) => void;
  Map: new (
    container: HTMLElement,
    opts: { center: { lat: number; lng: number }; zoom: number; clickableIcons?: boolean },
  ) => MapplsMap;
  Marker: new (opts: {
    map: MapplsMap;
    position: { lat: number; lng: number };
    html: string;
    width: number;
    height: number;
  }) => MapplsMarker;
}

declare global {
  interface Window {
    mappls?: MapplsNamespace;
  }
}

const loading = new Map<string, Promise<MapplsNamespace>>();

/**
 * Adds the script at `url` once per page and resolves when `isReady` holds,
 * since the map SDK and search plugin share the `mappls` global.
 */
function loadOnce(url: string, isReady: (m: MapplsNamespace | undefined) => boolean): Promise<MapplsNamespace> {
  if (isReady(window.mappls)) return Promise.resolve(window.mappls as MapplsNamespace);
  const pending = loading.get(url);
  if (pending) return pending;
  const promise = new Promise<MapplsNamespace>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    script.onload = () =>
      isReady(window.mappls) ? resolve(window.mappls as MapplsNamespace) : reject(new Error('Mappls script loaded without the expected API'));
    script.onerror = () => reject(new Error('Mappls script failed to load'));
    document.head.appendChild(script);
  }).catch((err: unknown) => {
    loading.delete(url);
    throw err;
  });
  loading.set(url, promise);
  return promise;
}

/**
 * Loads the Mappls Web Maps SDK with the browser (web app) key.
 *
 * @throws Rejects when the script fails to load (bad key, network).
 */
export function loadMapplsSdk(apiKey: string): Promise<MapplsNamespace> {
  return loadOnce(`${MAP_SDK_URL}&access_token=${encodeURIComponent(apiKey)}`, (m) => typeof m?.Map === 'function');
}

/**
 * Loads the Mappls search plugin (search and getPinDetails) with the browser
 * (web app) key. It works without the map SDK, so form pages without a map stay light.
 *
 * @throws Rejects when the script fails to load (bad key, network).
 */
export function loadMapplsSearchPlugin(apiKey: string): Promise<MapplsNamespace> {
  return loadOnce(`${PLUGINS_URL}&access_token=${encodeURIComponent(apiKey)}`, (m) => typeof m?.search === 'function');
}

/** Whether a map click landed on a marker, whose own handler deals with it. */
export function isMarkerClick(e: { originalEvent?: Event }): boolean {
  const target = e.originalEvent?.target;
  return target instanceof Element && target.closest('.maplibregl-marker, .mapboxgl-marker') !== null;
}
