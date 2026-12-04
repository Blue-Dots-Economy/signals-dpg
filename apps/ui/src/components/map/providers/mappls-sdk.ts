const SDK_URL = 'https://sdk.mappls.com/map/sdk/web?v=3.0';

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

interface MapplsNamespace {
  Map: new (container: HTMLElement, opts: { center: { lat: number; lng: number }; zoom: number }) => MapplsMap;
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

let loading: Promise<MapplsNamespace> | null = null;

/**
 * Loads the Mappls Web SDK once per page with the browser key.
 *
 * @throws Rejects when the script fails to load (bad key, network).
 */
export function loadMapplsSdk(apiKey: string): Promise<MapplsNamespace> {
  if (window.mappls) return Promise.resolve(window.mappls);
  if (loading) return loading;
  loading = new Promise<MapplsNamespace>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `${SDK_URL}&access_token=${encodeURIComponent(apiKey)}`;
    script.async = true;
    script.onload = () =>
      window.mappls ? resolve(window.mappls) : reject(new Error('Mappls SDK loaded without the mappls global'));
    script.onerror = () => reject(new Error('Mappls SDK failed to load'));
    document.head.appendChild(script);
  }).catch((err: unknown) => {
    loading = null;
    throw err;
  });
  return loading;
}

/** Whether a map click landed on a marker, whose own handler deals with it. */
export function isMarkerClick(e: { originalEvent?: Event }): boolean {
  const target = e.originalEvent?.target;
  return target instanceof Element && target.closest('.maplibregl-marker, .mapboxgl-marker') !== null;
}
