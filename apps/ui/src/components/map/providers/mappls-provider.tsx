import * as React from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { MapMarker, MapProviderProps, MapViewport, OpenSpotGroup } from '@/engine/types';
import { registerMapProvider } from '@/engine/map/map-registry';
import { useIsMobile } from '@/hooks/use-mobile';
import { useThemeMode } from '@/theme/mode-provider';
import { mapProviderApiKey } from '@/lib/map-config';
import { getIconForDomain } from '../domain-icons';
import { useMapClusters } from '../use-map-clusters';
import { openSpotGroupOf } from '../map-clusters';
import type { ClusterView, MapClusterItem } from '../map-clusters';
import { useStableCallback } from '../use-stable-callback';
import { PopupBody, PopupRendererProvider, SpotGroupBody, SpotGroupRendererProvider } from '../popup-renderer';
import { SelfMarkerContent, SELF_MARKER_GOOGLE_OFFSET_Y } from '../self-marker';
import { useViewportReportEmitter } from './use-viewport-report';
import {
  CLUSTER_CLICK_MAX_ZOOM,
  CLUSTER_ZOOM_ANIM_MS,
  ClusterBubble,
  PinContent,
  resolvePopupZIndex,
  resolveThemeColor,
} from './marker-shared';
import { isMarkerClick, loadMapplsSdk, type MapplsMap, type MapplsMarker } from '@/lib/mappls-sdk';

const SELF_MARKER_Z_INDEX = 0;
const ITEM_MARKER_Z_INDEX = 500;
/** The SDK's load event did not fire in testing, so readiness is polled. */
const LOADED_POLL_MS = 200;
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
  return (
    <div style={anchored(`translate(-50%, calc(-100% - ${POPUP_GAP_PX}px))`)} onClick={(e) => e.stopPropagation()}>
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
}: {
  item: Extract<MapClusterItem, { kind: 'cluster' }>;
  primary: string;
  onZoomTo: (lat: number, lng: number, expansionZoom: number) => void;
  onSpotClick: (group: OpenSpotGroup) => void;
  isSpotOpen: boolean;
  onSpotClose: () => void;
}) {
  const [hovered, setHovered] = React.useState(false);
  const zIndex = hovered || isSpotOpen ? resolvePopupZIndex() - 1 : 1000 + item.count;
  const host = useMarkerHost(item.lat, item.lng, zIndex);
  const group = React.useMemo(() => openSpotGroupOf(item), [item]);
  if (!host) return null;
  return createPortal(
    <>
      <div
        role="button"
        title={String(item.count)}
        style={{ ...anchored('translate(-50%, -50%)'), cursor: 'pointer' }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onClick={() => (group ? onSpotClick(group) : onZoomTo(item.lat, item.lng, item.expansionZoom))}
      >
        <ClusterBubble count={item.count} breakdown={item.breakdown} primary={primary} />
      </div>
      {group && isSpotOpen && (
        <PinPopup>
          <SpotGroupBody group={group} onClose={onSpotClose} />
        </PinPopup>
      )}
    </>,
    host,
  );
});

interface PointMarkerProps {
  marker: MapMarker;
  isActive: boolean;
  onClick: (marker: MapMarker) => void;
  onClose: () => void;
  onMarkerClick?: (id: string) => void;
  resolveIcon?: MapProviderProps['resolveIcon'];
  resolveMarkerImage?: MapProviderProps['resolveMarkerImage'];
}

const PointMarker = React.memo(function PointMarker({
  marker,
  isActive,
  onClick,
  onClose,
  onMarkerClick,
  resolveIcon,
  resolveMarkerImage,
}: PointMarkerProps) {
  const isMobile = useIsMobile();
  const host = useMarkerHost(marker.lat, marker.lng, isActive ? resolvePopupZIndex() : ITEM_MARKER_Z_INDEX);
  const DomainIcon = resolveIcon ? resolveIcon(marker) : getIconForDomain(marker.domain);
  const markerImage = resolveMarkerImage?.(marker) ?? null;
  if (!host) return null;
  return (
    <>
      {createPortal(
        <>
          <div
            role="button"
            title={marker.label}
            style={{ ...anchored('translate(-50%, -100%)'), cursor: 'pointer' }}
            onClick={() => {
              if (isActive) onClose();
              else onClick(marker);
              onMarkerClick?.(marker.id);
            }}
          >
            <PinContent icon={DomainIcon} image={markerImage} />
          </div>
          {isActive && !isMobile && (
            <PinPopup>
              <PopupBody marker={marker} onViewDetails={onMarkerClick} />
            </PinPopup>
          )}
        </>,
        host,
      )}
      {isActive &&
        isMobile &&
        createPortal(
          <div className="fixed inset-0 z-[2000] flex items-center justify-center p-3" role="dialog" aria-modal="true">
            <button type="button" aria-label="Close" className="absolute inset-0 bg-black/40" onClick={onClose} />
            <div className="relative">
              <PopupBody marker={marker} onViewDetails={onMarkerClick} />
            </div>
          </div>,
          document.body,
        )}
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
    zoom: map.getZoom(),
  };
}

interface MapViewControllerProps {
  center: [number, number];
  zoom: number;
  initialViewSet: boolean;
  focusNonce?: number;
}

/** Moves the camera to `center`/`zoom` when `initialViewSet`, or when `focusNonce` changes. */
function MapViewController({ center, zoom, initialViewSet, focusNonce }: MapViewControllerProps) {
  const map = useMapplsMap();
  const prevCenter = React.useRef<[number, number] | null>(null);
  const prevZoom = React.useRef<number | null>(null);
  const prevNonce = React.useRef<number | undefined>(focusNonce);
  React.useEffect(() => {
    if (!map || !initialViewSet) return;
    const sameCenter =
      prevCenter.current !== null && prevCenter.current[0] === center[0] && prevCenter.current[1] === center[1];
    if (prevNonce.current !== focusNonce || !sameCenter || prevZoom.current !== zoom) {
      map.easeTo({ center: [center[1], center[0]], zoom });
    }
    prevCenter.current = center;
    prevZoom.current = zoom;
    prevNonce.current = focusNonce;
  }, [center, zoom, initialViewSet, focusNonce, map]);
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

interface ClusterLayerProps {
  markers: MapMarker[];
  openSpotKey: string | null;
  onSpotClick: (group: OpenSpotGroup) => void;
  onSpotClose: () => void;
  activeMarkerId: string | null;
  onMarkerActivate: (marker: MapMarker) => void;
  onMarkerDeactivate: () => void;
  onMarkerClick?: (id: string) => void;
  resolveIcon?: MapProviderProps['resolveIcon'];
  resolveMarkerImage?: MapProviderProps['resolveMarkerImage'];
}

/** Draws only the bubbles and pins in view, as computed by the shared clustering module. */
function ClusterLayer({
  markers,
  openSpotKey,
  onSpotClick,
  onSpotClose,
  activeMarkerId,
  onMarkerActivate,
  onMarkerDeactivate,
  onMarkerClick,
  resolveIcon,
  resolveMarkerImage,
}: Readonly<ClusterLayerProps>) {
  const map = useMapplsMap();
  const view = useClusterView();
  const items = useMapClusters(markers, view, { maxZoom: CLUSTER_CLICK_MAX_ZOOM });
  const { resolved: themeMode } = useThemeMode();
  const primary = React.useMemo(() => resolveThemeColor('--primary', '#6b7280'), [themeMode]);

  React.useEffect(() => {
    if (activeMarkerId && !items.some((item) => item.kind === 'point' && item.marker.id === activeMarkerId)) {
      onMarkerDeactivate();
    }
  }, [items, activeMarkerId, onMarkerDeactivate]);

  React.useEffect(() => {
    if (openSpotKey && !items.some((item) => item.key === openSpotKey)) onSpotClose();
  }, [items, openSpotKey, onSpotClose]);

  const zoomTo = React.useCallback(
    (lat: number, lng: number, expansionZoom: number) => {
      if (!map) return;
      const current = map.getZoom();
      const zoom =
        current >= CLUSTER_CLICK_MAX_ZOOM
          ? current
          : Math.min(Math.max(expansionZoom, current + 1), CLUSTER_CLICK_MAX_ZOOM);
      map.easeTo({ center: [lng, lat], zoom, duration: CLUSTER_ZOOM_ANIM_MS });
    },
    [map],
  );

  return (
    <>
      {items.map((item) =>
        item.kind === 'cluster' ? (
          <ClusterMarker
            key={item.key}
            item={item}
            primary={primary}
            onZoomTo={zoomTo}
            onSpotClick={onSpotClick}
            isSpotOpen={openSpotKey === item.key}
            onSpotClose={onSpotClose}
          />
        ) : (
          <PointMarker
            key={item.key}
            marker={item.marker}
            isActive={activeMarkerId === item.marker.id}
            onClick={onMarkerActivate}
            onClose={onMarkerDeactivate}
            onMarkerClick={onMarkerClick}
            resolveIcon={resolveIcon}
            resolveMarkerImage={resolveMarkerImage}
          />
        ),
      )}
    </>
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

/** Creates the Mappls map in `container` and returns it once its style has loaded. */
function useMapplsInstance(
  container: HTMLDivElement | null,
  apiKey: string | undefined,
  initial: { center: [number, number]; zoom: number },
): { map: MapplsMap | null; failed: boolean } {
  const [map, setMap] = React.useState<MapplsMap | null>(null);
  const [failed, setFailed] = React.useState(false);
  const initialRef = React.useRef(initial);
  React.useEffect(() => {
    if (!container || !apiKey) return;
    let cancelled = false;
    let instance: MapplsMap | null = null;
    let poll: number | undefined;
    loadMapplsSdk(apiKey)
      .then((sdk) => {
        if (cancelled) return;
        const { center, zoom } = initialRef.current;
        instance = new sdk.Map(container, { center: { lat: center[0], lng: center[1] }, zoom });
        poll = window.setInterval(() => {
          if (instance?.loaded()) {
            window.clearInterval(poll);
            if (!cancelled) setMap(instance);
          }
        }, LOADED_POLL_MS);
      })
      .catch((err: unknown) => {
        console.error('Mappls map failed to load:', err);
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      window.clearInterval(poll);
      instance?.remove();
      setMap(null);
    };
  }, [container, apiKey]);
  return { map, failed };
}

const noActivation = (_marker: MapMarker) => {};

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
}: MapProviderProps) {
  const { t } = useTranslation();
  const apiKey = mapProviderApiKey('mappls');
  const [container, setContainer] = React.useState<HTMLDivElement | null>(null);
  const { map, failed } = useMapplsInstance(container, apiKey, { center, zoom });
  const [activeMarker, setActiveMarker] = React.useState<MapMarker | null>(null);
  const [openSpotKey, setOpenSpotKey] = React.useState<string | null>(null);
  const activateMarker = React.useCallback((marker: MapMarker) => {
    setOpenSpotKey(null);
    setActiveMarker(marker);
  }, []);
  const deactivateMarker = React.useCallback(() => setActiveMarker(null), []);
  const closeSpot = React.useCallback(() => setOpenSpotKey(null), []);
  const stableSpotGroupSelect = useStableCallback(onSpotGroupSelect);
  const spotClick = React.useCallback(
    (group: OpenSpotGroup) => {
      if (!showPopup) {
        stableSpotGroupSelect?.(group);
        return;
      }
      setActiveMarker(null);
      setOpenSpotKey(group.key);
    },
    [showPopup, stableSpotGroupSelect],
  );
  const stableMarkerClick = useStableCallback(onMarkerClick);
  const stableResolveIcon = useStableCallback(resolveIcon);
  const stableResolveMarkerImage = useStableCallback(resolveMarkerImage);

  const prevClosePopupNonce = React.useRef<number | undefined>(closePopupNonce);
  React.useEffect(() => {
    if (prevClosePopupNonce.current !== closePopupNonce) {
      setActiveMarker(null);
      setOpenSpotKey(null);
    }
    prevClosePopupNonce.current = closePopupNonce;
  }, [closePopupNonce]);

  React.useEffect(() => {
    if (!map) return;
    const closeOnEmptyClick = (e: { originalEvent?: Event }) => {
      if (isMarkerClick(e)) return;
      setActiveMarker(null);
      setOpenSpotKey(null);
    };
    map.on('click', closeOnEmptyClick);
    return () => map.off('click', closeOnEmptyClick);
  }, [map]);

  if (!apiKey || failed) {
    return (
      <div className="flex h-full items-center justify-center rounded-lg border border-dashed">
        <p className="text-muted-foreground">{t('map.mappls_not_configured')}</p>
      </div>
    );
  }

  return (
    <div className="relative h-full w-full">
      <div ref={setContainer} className="h-full w-full rounded-lg" data-testid="mappls-map" />
      {map && (
        <MapContext.Provider value={map}>
          <MapViewController center={center} zoom={zoom} initialViewSet={initialViewSet} focusNonce={focusNonce} />
          {onViewportChange && <ViewportReporter onViewportChange={onViewportChange} />}
          <PopupRendererProvider value={renderPopup}>
            <SpotGroupRendererProvider value={renderSpotGroup}>
              <ClusterLayer
                markers={markers}
                openSpotKey={openSpotKey}
                onSpotClick={spotClick}
                onSpotClose={closeSpot}
                activeMarkerId={activeMarker?.id ?? null}
                onMarkerActivate={showPopup ? activateMarker : noActivation}
                onMarkerDeactivate={deactivateMarker}
                onMarkerClick={stableMarkerClick}
                resolveIcon={stableResolveIcon}
                resolveMarkerImage={stableResolveMarkerImage}
              />
            </SpotGroupRendererProvider>
          </PopupRendererProvider>
          {selfLocation && (
            <SelfMarker lat={selfLocation.lat} lng={selfLocation.lng} label={t('map.you_are_here_short')} />
          )}
        </MapContext.Provider>
      )}
    </div>
  );
}

registerMapProvider({ name: 'mappls', component: MapplsMapProvider });
