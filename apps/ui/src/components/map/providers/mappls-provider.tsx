import * as React from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { MapProviderProps, MapViewport } from '@/engine/types';
import { useIsMobile } from '@/hooks/use-mobile';
import { useThemeMode } from '@/theme/mode-provider';
import { mapProviderApiKey } from '@/lib/map-config';
import { Button } from '@/components/ui/button';
import { getIconForDomain } from '../domain-icons';
import { useMapClusters } from '../use-map-clusters';
import type { ClusterView } from '../map-clusters';
import { useStableCallback } from '../use-stable-callback';
import { PopupBody, SpotGroupBody } from '../popup-renderer';
import { SelfMarkerContent, SELF_MARKER_GOOGLE_OFFSET_Y } from '../self-marker';
import { useViewportReportEmitter } from './use-viewport-report';
import {
  ClusterItems,
  MobilePopupOverlay,
  ProviderClusterLayer,
  clusterClickZoom,
  popupPanY,
  useClusterBubble,
  useRecenter,
  useClusterLayerSync,
  useMarkerPopupState,
  type ClusterLayerProps,
  type ClusterMarkerProps,
  type PointMarkerProps,
} from './cluster-layer-shared';
import {
  CLUSTER_CLICK_MAX_ZOOM,
  CLUSTER_ZOOM_ANIM_MS,
  ClusterBubble,
  PinContent,
  useVerifiedLabels,
  resolvePopupZIndex,
} from './marker-shared';
import { isMarkerClick, loadMapplsSdk, type MapplsMap, type MapplsMarker } from '@/lib/mappls-sdk';

const SELF_MARKER_Z_INDEX = 0;
const ITEM_MARKER_Z_INDEX = 500;
/**
 * Readiness is polled: the SDK's load event is unreliable and the map gets its
 * methods only after it initialises.
 */
const LOADED_POLL_MS = 200;
/** After this long without loading, the map shows the slow-load notice with a retry. */
export const LOADED_DEADLINE_MS = 15_000;
/** Resets the native button look so the pin or bubble inside draws as before. */
const MARKER_BUTTON_CLASS = 'block cursor-pointer border-0 bg-transparent p-0';
/**
 * Mappls draws 512 px tiles, so its zoom z matches z + 1 on 256 px-tile maps.
 * The app uses the 256 px scale; only SDK calls use Mappls' scale.
 */
const SDK_ZOOM_OFFSET = 1;
const toSdkZoom = (zoom: number) => zoom - SDK_ZOOM_OFFSET;
const fromSdkZoom = (zoom: number) => zoom + SDK_ZOOM_OFFSET;
/** The account's default map style. */
const DAY_STYLE = 'standard-day';
/** Gap between a pin's tip and its popup card, in px. */
const POPUP_GAP_PX = 36;

const MapContext = React.createContext<MapplsMap | null>(null);
const useMapplsMap = () => React.useContext(MapContext);

/**
 * A Mappls marker at `lat`/`lng` whose element hosts React content. The
 * element is a 1×1 px box centred on the point.
 */
function useMarkerHost(lat: number, lng: number, zIndex: number): HTMLElement | null {
  const map = useMapplsMap();
  const markerRef = React.useRef<MapplsMarker | null>(null);
  const [host, setHost] = React.useState<HTMLElement | null>(null);
  React.useEffect(() => {
    const sdk = window.mappls;
    if (!map || !sdk) return;
    const marker = new sdk.Marker({ map, position: { lat, lng }, html: '<div></div>', width: 1, height: 1 });
    const el = marker.getElement();
    el.innerHTML = '';
    el.style.overflow = 'visible';
    el.style.background = 'none';
    markerRef.current = marker;
    setHost(el);
    return () => {
      marker.remove();
      markerRef.current = null;
      setHost(null);
    };
  }, [map, lat, lng]);
  React.useEffect(() => {
    markerRef.current?.setZIndex(zIndex);
  }, [zIndex, host]);
  return host;
}

const anchored = (transform: string): React.CSSProperties => ({ position: 'absolute', left: 0, top: 0, transform });

/** The open card above a pin, kept inside the marker so it moves with it. */
function PinPopup({ children }: Readonly<{ children: React.ReactNode }>) {
  const map = useMapplsMap();
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    const el = ref.current;
    if (!map || !el) return;
    const fit = () => {
      if (!el.isConnected) return;
      const dy = popupPanY(map.getContainer().getBoundingClientRect(), el.getBoundingClientRect());
      if (Math.abs(dy) > 1) map.panBy([0, dy]);
    };
    let frame = requestAnimationFrame(fit);
    // The card can grow after it opens ("View more details"), so refit on resize.
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(fit);
          });
    observer?.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [map]);
  return (
    <div ref={ref} style={anchored(`translate(-50%, calc(-100% - ${POPUP_GAP_PX}px))`)}>
      {children}
    </div>
  );
}

const ClusterMarker = React.memo(function ClusterMarker({
  item,
  primary,
  onZoomTo,
  onSpotClick,
  isSpotOpen,
  onSpotClose,
}: Readonly<ClusterMarkerProps>) {
  const verifiedLabels = useVerifiedLabels();
  const { group, hovered, handlers } = useClusterBubble({ item, primary, onZoomTo, onSpotClick, isSpotOpen, onSpotClose });
  const zIndex = hovered || isSpotOpen ? resolvePopupZIndex() - 1 : 1000 + item.count;
  const host = useMarkerHost(item.lat, item.lng, zIndex);
  if (!host) return null;
  return createPortal(
    <>
      <button
        type="button"
        title={String(item.count)}
        className={MARKER_BUTTON_CLASS}
        style={anchored('translate(-50%, -50%)')}
        {...handlers}
      >
        <ClusterBubble
          count={item.count}
          verified={item.verified}
          verifiedLabel={verifiedLabels.cluster(item.verified)}
          breakdown={item.breakdown}
          primary={primary}
        />
      </button>
      {group && isSpotOpen && (
        <PinPopup>
          <SpotGroupBody group={group} onClose={onSpotClose} />
        </PinPopup>
      )}
    </>,
    host,
  );
});

const PointMarker = React.memo(function PointMarker({
  marker,
  isActive,
  onClick,
  onClose,
  onMarkerClick,
  resolveIcon,
  resolveMarkerImage,
}: Readonly<PointMarkerProps>) {
  const isMobile = useIsMobile();
  const host = useMarkerHost(marker.lat, marker.lng, isActive ? resolvePopupZIndex() : ITEM_MARKER_Z_INDEX);
  const DomainIcon = resolveIcon ? resolveIcon(marker) : getIconForDomain(marker.domain);
  const markerImage = resolveMarkerImage?.(marker) ?? null;
  const verifiedLabels = useVerifiedLabels();
  if (!host) return null;
  return (
    <>
      {createPortal(
        <>
          <button
            type="button"
            title={marker.label}
            className={MARKER_BUTTON_CLASS}
            style={anchored('translate(-50%, -100%)')}
            onClick={() => {
              if (isActive) onClose();
              else onClick(marker);
              onMarkerClick?.(marker.id);
            }}
          >
            <PinContent icon={DomainIcon} image={markerImage} verifiedLabel={marker.verified ? verifiedLabels.pin : undefined} />
          </button>
          {isActive && !isMobile && (
            <PinPopup>
              <PopupBody marker={marker} onViewDetails={onMarkerClick} />
            </PinPopup>
          )}
        </>,
        host,
      )}
      {isActive && isMobile && <MobilePopupOverlay marker={marker} onClose={onClose} onMarkerClick={onMarkerClick} />}
    </>
  );
});

/** Subscribes `handler` to a map event for the life of the component. */
function useMapEvent(event: string, handler: (e: { originalEvent?: Event }) => void): void {
  const map = useMapplsMap();
  const stable = useStableCallback(handler);
  React.useEffect(() => {
    if (!map || !stable) return;
    map.on(event, stable);
    return () => map.off(event, stable);
  }, [map, event, stable]);
}

function readView(map: MapplsMap): { center: { lat: number; lng: number }; ne: { lat: number; lng: number }; sw: { lat: number; lng: number }; zoom: number } {
  const bounds = map.getBounds();
  const c = map.getCenter();
  return {
    center: { lat: c.lat, lng: c.lng },
    ne: bounds.getNorthEast(),
    sw: bounds.getSouthWest(),
    zoom: fromSdkZoom(map.getZoom()),
  };
}

interface MapViewControllerProps {
  center: [number, number];
  zoom: number;
  initialViewSet: boolean;
  focusNonce?: number;
}

/** Moves the camera to `center`/`zoom` when `initialViewSet`, or when `focusNonce` changes. */
function MapViewController(props: Readonly<MapViewControllerProps>) {
  const map = useMapplsMap();
  const moveTo = React.useMemo(
    () =>
      map
        ? (center: [number, number], zoom: number) =>
            map.easeTo({ center: [center[1], center[0]], zoom: toSdkZoom(zoom) })
        : null,
    [map],
  );
  useRecenter(props, moveTo);
  return null;
}

/** Reports the viewport once on mount and after each movement stops. */
function ViewportReporter({ onViewportChange }: { onViewportChange: (viewport: MapViewport) => void }) {
  const map = useMapplsMap();
  const { emit, emitNow } = useViewportReportEmitter(onViewportChange);
  React.useEffect(() => {
    if (!map) return;
    const v = readView(map);
    emitNow(v.center, { ne: v.ne, sw: v.sw }, v.zoom);
  }, [map, emitNow]);
  useMapEvent('moveend', () => {
    if (!map) return;
    const v = readView(map);
    emit(v.center, { ne: v.ne, sw: v.sw }, v.zoom);
  });
  return null;
}

/** The map's bounds and zoom for clustering, refreshed after each movement. */
function useClusterView(): ClusterView | null {
  const map = useMapplsMap();
  const [view, setView] = React.useState<ClusterView | null>(null);
  const read = React.useCallback(() => {
    if (!map) return;
    const { ne, sw, zoom } = readView(map);
    const wraps = sw.lng > ne.lng;
    setView({ west: wraps ? -180 : sw.lng, south: sw.lat, east: wraps ? 180 : ne.lng, north: ne.lat, zoom });
  }, [map]);
  React.useEffect(read, [read]);
  useMapEvent('moveend', read);
  return view;
}

/** Draws only the bubbles and pins in view, as computed by the shared clustering module. */
function ClusterLayer(props: Readonly<ClusterLayerProps>) {
  const map = useMapplsMap();
  const view = useClusterView();
  const items = useMapClusters(props.markers, view, { maxZoom: CLUSTER_CLICK_MAX_ZOOM });
  const primary = useClusterLayerSync(items, props);
  const zoomTo = React.useCallback(
    (lat: number, lng: number, expansionZoom: number) => {
      map?.easeTo({
        center: [lng, lat],
        zoom: toSdkZoom(clusterClickZoom(fromSdkZoom(map.getZoom()), expansionZoom)),
        duration: CLUSTER_ZOOM_ANIM_MS,
      });
    },
    [map],
  );
  return (
    <ClusterItems
      items={items}
      primary={primary}
      onZoomTo={zoomTo}
      layer={props}
      ClusterMarker={ClusterMarker}
      PointMarker={PointMarker}
    />
  );
}

/** "You are here": never clustered and not clickable. */
function SelfMarker({ lat, lng, label }: { lat: number; lng: number; label: string }) {
  const host = useMarkerHost(lat, lng, SELF_MARKER_Z_INDEX);
  if (!host) return null;
  return createPortal(
    <div
      style={{
        ...anchored(`translate(-50%, calc(-100% + ${SELF_MARKER_GOOGLE_OFFSET_Y}px))`),
        pointerEvents: 'none',
      }}
    >
      <SelfMarkerContent label={label} />
    </div>,
    host,
  );
}

/** Why the map is not shown: the SDK or key failed, or it did not load in time. */
type MapplsFailure = 'config' | 'slow';

/**
 * Creates the Mappls map in `container` and returns it once its style has
 * loaded; `retry` rebuilds it after a slow load.
 */
function useMapplsInstance(
  container: HTMLDivElement | null,
  apiKey: string | undefined,
  initial: { center: [number, number]; zoom: number },
): { map: MapplsMap | null; failure: MapplsFailure | null; retry: () => void } {
  const [map, setMap] = React.useState<MapplsMap | null>(null);
  const [failure, setFailure] = React.useState<MapplsFailure | null>(null);
  const [attempt, setAttempt] = React.useState(0);
  const initialRef = React.useRef(initial);
  const retry = React.useCallback(() => {
    setFailure(null);
    setAttempt((n) => n + 1);
  }, []);
  React.useEffect(() => {
    if (!container || !apiKey) return;
    let cancelled = false;
    let instance: MapplsMap | null = null;
    let poll: number | undefined;
    loadMapplsSdk(apiKey)
      .then((sdk) => {
        if (cancelled) return;
        const { center, zoom } = initialRef.current;
        // clickableIcons off: a tap on our pins must not also open Mappls' own place popup.
        instance = new sdk.Map(container, {
          center: { lat: center[0], lng: center[1] },
          zoom: toSdkZoom(zoom),
          clickableIcons: false,
        });
        const deadline = Date.now() + LOADED_DEADLINE_MS;
        poll = window.setInterval(() => {
          if (typeof instance?.loaded === 'function' && instance.loaded()) {
            window.clearInterval(poll);
            if (!cancelled) setMap(instance);
          } else if (Date.now() >= deadline) {
            window.clearInterval(poll);
            console.error(`Mappls map did not load within ${LOADED_DEADLINE_MS} ms`);
            if (!cancelled) setFailure('slow');
          }
        }, LOADED_POLL_MS);
      })
      .catch((err: unknown) => {
        console.error('Mappls map failed to load:', err);
        if (!cancelled) setFailure('config');
      });
    return () => {
      cancelled = true;
      window.clearInterval(poll);
      try {
        if (typeof instance?.remove === 'function') instance.remove();
      } catch (err) {
        console.warn('Mappls map could not be removed:', err);
      }
      setMap(null);
    };
  }, [container, apiKey, attempt]);
  React.useEffect(() => {
    if (!map || !container || typeof ResizeObserver === 'undefined') return;
    // MapLibre only re-measures on window resize; layout changes to the box need this.
    const observer = new ResizeObserver(() => map.resize());
    observer.observe(container);
    return () => observer.disconnect();
  }, [map, container]);
  return { map, failure, retry };
}

/**
 * Pure: the account style for the app theme. Dark mode uses the day style's
 * `-night` pair, else any `-night` style, else stays on day.
 */
export function mapplsStyleFor(theme: 'light' | 'dark', styles: unknown): string {
  if (theme !== 'dark' || !Array.isArray(styles)) return DAY_STYLE;
  const names = (styles as Array<{ name?: unknown }>)
    .map((s) => s.name)
    .filter((n): n is string => typeof n === 'string');
  const pair = DAY_STYLE.replace(/-day$/, '-night');
  return names.find((n) => n === pair) ?? names.find((n) => n.endsWith('-night')) ?? DAY_STYLE;
}

/** Follows the app's light/dark theme with the account's day/night map style. */
function useMapplsTheme(map: MapplsMap | null): void {
  const { resolved: theme } = useThemeMode();
  const applied = React.useRef(DAY_STYLE);
  React.useEffect(() => {
    applied.current = DAY_STYLE;
  }, [map]);
  React.useEffect(() => {
    const sdk = window.mappls;
    if (!map || !sdk?.setStyle) return;
    const wanted = mapplsStyleFor(theme === 'dark' ? 'dark' : 'light', sdk.getStyles?.());
    if (wanted === applied.current) return;
    sdk.setStyle(wanted);
    applied.current = wanted;
  }, [map, theme]);
}

/** Mappls (MapmyIndia) map provider, on the Mappls Web SDK v3. */
export function MapplsMapProvider({
  center,
  zoom,
  markers,
  onMarkerClick,
  initialViewSet = false,
  focusNonce,
  closePopupNonce,
  selfLocation,
  renderPopup,
  showPopup = true,
  resolveIcon,
  resolveMarkerImage,
  onViewportChange,
  renderSpotGroup,
  onSpotGroupSelect,
}: Readonly<MapProviderProps>) {
  const { t } = useTranslation();
  const apiKey = mapProviderApiKey();
  // The Mappls SDK finds its container by id; without one it returns an empty map object.
  const containerId = `mappls-map-${React.useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [container, setContainer] = React.useState<HTMLDivElement | null>(null);
  const { map, failure, retry } = useMapplsInstance(container, apiKey, { center, zoom });
  useMapplsTheme(map);
  const popup = useMarkerPopupState({ showPopup, onSpotGroupSelect, closePopupNonce });
  const { closeAll } = popup;

  React.useEffect(() => {
    if (!map) return;
    const closeOnEmptyClick = (e: { originalEvent?: Event }) => {
      if (!isMarkerClick(e)) closeAll();
    };
    map.on('click', closeOnEmptyClick);
    return () => map.off('click', closeOnEmptyClick);
  }, [map, closeAll]);

  if (failure === 'slow') {
    return (
      <div className="flex h-full items-center justify-center rounded-lg border border-dashed">
        <div className="text-center">
          <p className="text-muted-foreground">{t('map.mappls_slow')}</p>
          <Button variant="outline" size="sm" className="mt-2" onClick={retry}>
            {t('map.retry')}
          </Button>
        </div>
      </div>
    );
  }

  if (!apiKey || failure === 'config') {
    return (
      <div className="flex h-full items-center justify-center rounded-lg border border-dashed">
        <div className="text-center">
          <p className="text-muted-foreground">{t('map.mappls_not_configured')}</p>
          {!apiKey && <p className="mt-1 text-xs text-muted-foreground">{t('map.provider_key_missing')}</p>}
        </div>
      </div>
    );
  }

  return (
    <div className="relative h-full w-full">
      <div id={containerId} ref={setContainer} className="h-full w-full rounded-lg" data-testid="mappls-map" />
      {map && (
        <MapContext.Provider value={map}>
          <MapViewController center={center} zoom={zoom} initialViewSet={initialViewSet} focusNonce={focusNonce} />
          {onViewportChange && <ViewportReporter onViewportChange={onViewportChange} />}
          <ProviderClusterLayer
            ClusterLayer={ClusterLayer}
            markers={markers}
            popup={popup}
            renderPopup={renderPopup}
            renderSpotGroup={renderSpotGroup}
            onMarkerClick={onMarkerClick}
            resolveIcon={resolveIcon}
            resolveMarkerImage={resolveMarkerImage}
          />
          {selfLocation && (
            <SelfMarker lat={selfLocation.lat} lng={selfLocation.lng} label={t('map.you_are_here_short')} />
          )}
        </MapContext.Provider>
      )}
    </div>
  );
}
