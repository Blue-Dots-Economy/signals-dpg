/// <reference types="google.maps" />
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import {
  AdvancedMarker,
  APIProvider,
  ColorScheme,
  InfoWindow,
  Map,
  useAdvancedMarkerRef,
  useMap,
} from '@vis.gl/react-google-maps';
import type { MapProviderProps, MapViewport } from '@/engine/types';
import { registerMapProvider } from '@/engine/map/map-registry';
import { useIsMobile } from '@/hooks/use-mobile';
import { useThemeMode } from '@/theme/mode-provider';
import { getIconForDomain } from '../domain-icons';
import { useMapClusters } from '../use-map-clusters';
import { openSpotGroupOf } from '../map-clusters';
import type { ClusterView } from '../map-clusters';
import { useStableCallback } from '../use-stable-callback';
import { PopupBody, PopupRendererProvider, SpotGroupBody, SpotGroupRendererProvider } from '../popup-renderer';
import { SelfMarkerContent, SELF_MARKER_GOOGLE_OFFSET_Y } from '../self-marker';
import { mapProviderApiKey } from '@/lib/map-config';
import { useViewportReportEmitter } from './use-viewport-report';
import {
  ClusterItems,
  MobilePopupOverlay,
  clusterClickZoom,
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
  resolvePopupZIndex,
} from './marker-shared';

// Stacking: self (0) < item pins (500) < clusters (1000 + count) < popup, so a pin on the viewer's own spot stays clickable.
const SELF_MARKER_Z_INDEX = 0;
const ITEM_MARKER_Z_INDEX = 500;
/**
 * Animates the camera to `target` over CLUSTER_ZOOM_ANIM_MS with
 * `moveCamera`. The map has a `mapId` (vector map), so fractional zoom renders
 * crisply. `animRef` holds the in-flight frame so a new click or unmount
 * cancels it.
 */
function animateMapCamera(
  map: google.maps.Map,
  target: { lat: number; lng: number; zoom: number },
  animRef: React.MutableRefObject<number | null>,
): void {
  if (animRef.current != null) cancelAnimationFrame(animRef.current);
  const startZoom = map.getZoom() ?? target.zoom;
  const c = map.getCenter();
  const startLat = c ? c.lat() : target.lat;
  const startLng = c ? c.lng() : target.lng;
  const start = performance.now();
  const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
  const frame = (now: number) => {
    const p = Math.min((now - start) / CLUSTER_ZOOM_ANIM_MS, 1);
    const e = easeOutCubic(p);
    map.moveCamera({
      center: {
        lat: startLat + (target.lat - startLat) * e,
        lng: startLng + (target.lng - startLng) * e,
      },
      zoom: startZoom + (target.zoom - startZoom) * e,
    });
    animRef.current = p < 1 ? requestAnimationFrame(frame) : null;
  };
  animRef.current = requestAnimationFrame(frame);
}

const ClusterMarker = React.memo(function ClusterMarker({
  item,
  primary,
  onZoomTo,
  onSpotClick,
  isSpotOpen,
  onSpotClose,
}: Readonly<ClusterMarkerProps>) {
  const [markerRef, markerEl] = useAdvancedMarkerRef();
  const position = React.useMemo(() => ({ lat: item.lat, lng: item.lng }), [item.lat, item.lng]);
  const group = React.useMemo(() => openSpotGroupOf(item), [item]);
  const [hovered, setHovered] = React.useState(false);
  return (
    <>
      <AdvancedMarker
        ref={markerRef}
        position={position}
        title={String(item.count)}
        zIndex={hovered ? resolvePopupZIndex() - 1 : 1000 + item.count}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onClick={() => (group ? onSpotClick(group) : onZoomTo(item.lat, item.lng, item.expansionZoom))}
      >
        {/* AdvancedMarker anchors content bottom-centre; shift down so the bubble is centred on the point. */}
        <ClusterBubble count={item.count} breakdown={item.breakdown} primary={primary} offsetY="50%" />
      </AdvancedMarker>
      {group && isSpotOpen && markerEl && (
        <InfoWindow anchor={markerEl} onCloseClick={onSpotClose} headerDisabled zIndex={resolvePopupZIndex()}>
          <SpotGroupBody group={group} onClose={onSpotClose} />
        </InfoWindow>
      )}
    </>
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
  const [markerRef, markerEl] = useAdvancedMarkerRef();
  const map = useMap();
  const isMobile = useIsMobile();

  // Google auto-pans an InfoWindow into view when it opens, not when its
  // content later grows, so a resize observer pans the map to keep the card
  // visible.
  const popupObserverRef = React.useRef<ResizeObserver | null>(null);
  const popupPrevHeightRef = React.useRef<number | null>(null);

  const fitPopupInView = React.useCallback(
    (el: HTMLElement) => {
      if (!map) return;
      const mapDiv = map.getDiv();
      if (!mapDiv) return;
      const mapRect = mapDiv.getBoundingClientRect();
      const cardRect = el.getBoundingClientRect();
      const MARGIN = 16;
      const topOverflow = mapRect.top + MARGIN - cardRect.top;
      const bottomOverflow = cardRect.bottom - (mapRect.bottom - MARGIN);
      // Prefer revealing a clipped top (the header); otherwise a clipped bottom.
      const dy = topOverflow > 0 ? -topOverflow : bottomOverflow > 0 ? bottomOverflow : 0;
      if (Math.abs(dy) > 1) map.panBy(0, dy);
    },
    [map]
  );

  const popupContentRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      popupObserverRef.current?.disconnect();
      popupPrevHeightRef.current = null;
      if (!node) return;
      const ro = new ResizeObserver(() => {
        const h = node.getBoundingClientRect().height;
        // Skip the first measurement so this does not fight Google's
        // open-time auto-pan.
        if (
          popupPrevHeightRef.current !== null &&
          Math.abs(h - popupPrevHeightRef.current) > 1
        ) {
          requestAnimationFrame(() => fitPopupInView(node));
        }
        popupPrevHeightRef.current = h;
      });
      ro.observe(node);
      popupObserverRef.current = ro;
    },
    [fitPopupInView]
  );

  React.useEffect(() => () => popupObserverRef.current?.disconnect(), []);

  const DomainIcon = resolveIcon ? resolveIcon(marker) : getIconForDomain(marker.domain);
  const markerImage = resolveMarkerImage?.(marker) ?? null;

  const position = React.useMemo(() => ({ lat: marker.lat, lng: marker.lng }), [marker.lat, marker.lng]);

  return (
    <>
      <AdvancedMarker
        ref={markerRef}
        position={position}
        title={marker.label}
        // Above the "You" self-marker; see ITEM_MARKER_Z_INDEX.
        zIndex={ITEM_MARKER_Z_INDEX}
        onClick={() => {
          if (isActive) {
            onClose();
          } else {
            onClick(marker);
          }
          onMarkerClick?.(marker.id);
        }}
      >
        {/*
         * A styled div child rather than <Pin glyph>: vis.gl's glyph prop takes
         * a string or DOM element, and a React icon node silently renders
         * nothing.
         */}
        <PinContent icon={DomainIcon} image={markerImage} />
      </AdvancedMarker>
      {isActive &&
        (isMobile
          ? <MobilePopupOverlay marker={marker} onClose={onClose} onMarkerClick={onMarkerClick} />
          : markerEl && (
              <InfoWindow anchor={markerEl} onCloseClick={onClose} headerDisabled zIndex={resolvePopupZIndex()}>
                <div ref={popupContentRef}>
                  <PopupBody marker={marker} onViewDetails={onMarkerClick} />
                </div>
              </InfoWindow>
            ))}
    </>
  );
});

// Pans/zooms the map to `center`/`zoom` when `initialViewSet` is true; when
// false it leaves the map alone so it does not fight user panning.

interface MapViewControllerProps {
  center: [number, number];
  zoom: number;
  initialViewSet: boolean;
  focusNonce?: number;
}

function MapViewController({ center, zoom, initialViewSet, focusNonce }: MapViewControllerProps) {
  const map = useMap();
  const prevCenter = React.useRef<[number, number] | null>(null);
  const prevZoom = React.useRef<number | null>(null);
  const prevNonce = React.useRef<number | undefined>(focusNonce);

  React.useEffect(() => {
    if (!map || !initialViewSet) return;

    const sameCenter =
      prevCenter.current !== null &&
      prevCenter.current[0] === center[0] &&
      prevCenter.current[1] === center[1];
    const sameZoom = prevZoom.current === zoom;
    // An explicit recenter intent (nonce bump) snaps back even if the
    // coordinate is unchanged and the user has since panned away.
    const nonceChanged = prevNonce.current !== focusNonce;

    if (nonceChanged || !sameCenter || !sameZoom) {
      map.panTo({ lat: center[0], lng: center[1] });
      map.setZoom(zoom);
    }

    prevCenter.current = center;
    prevZoom.current = zoom;
    prevNonce.current = focusNonce;
  }, [center, zoom, initialViewSet, focusNonce, map]);

  return null;
}

// Reports the viewport (centre, bounds corners, zoom) on debounced `idle`.
// Mounted only when `onViewportChange` is provided. Also emits once on mount
// for parity with the Leaflet provider; skipped when bounds are not ready,
// since the first `idle` covers it.

function ViewportReporter({ onViewportChange }: { onViewportChange: (viewport: MapViewport) => void }) {
  const map = useMap();
  const { emit, emitNow } = useViewportReportEmitter(onViewportChange);

  React.useEffect(() => {
    if (!map) return;
    const listener = map.addListener('idle', () => {
      const center = map.getCenter();
      const bounds = map.getBounds();
      if (!center || !bounds) return;
      const ne = bounds.getNorthEast();
      const sw = bounds.getSouthWest();
      emit(
        { lat: center.lat(), lng: center.lng() },
        { ne: { lat: ne.lat(), lng: ne.lng() }, sw: { lat: sw.lat(), lng: sw.lng() } },
        map.getZoom(),
      );
    });

    const center = map.getCenter();
    const bounds = map.getBounds();
    if (center && bounds) {
      const ne = bounds.getNorthEast();
      const sw = bounds.getSouthWest();
      emitNow(
        { lat: center.lat(), lng: center.lng() },
        { ne: { lat: ne.lat(), lng: ne.lng() }, sw: { lat: sw.lat(), lng: sw.lng() } },
        map.getZoom(),
      );
    }

    return () => listener.remove();
  }, [map, emit, emitNow]);

  return null;
}

/** The map's current bounds and zoom, updated on every `idle`; null until the map has bounds. */
function useGoogleClusterView(map: google.maps.Map | null): ClusterView | null {
  const [view, setView] = React.useState<ClusterView | null>(null);
  React.useEffect(() => {
    if (!map) return;
    const read = () => {
      const bounds = map.getBounds();
      const zoom = map.getZoom();
      if (!bounds || zoom == null) return;
      const ne = bounds.getNorthEast();
      const sw = bounds.getSouthWest();
      const wraps = sw.lng() > ne.lng();
      setView({
        west: wraps ? -180 : sw.lng(),
        south: sw.lat(),
        east: wraps ? 180 : ne.lng(),
        north: ne.lat(),
        zoom,
      });
    };
    read();
    const listener = map.addListener('idle', read);
    return () => listener.remove();
  }, [map]);
  return view;
}

/** Draws only the bubbles and pins in view, as computed by the shared clustering module. */
function ClusterLayer(props: Readonly<ClusterLayerProps>) {
  const map = useMap();
  const view = useGoogleClusterView(map);
  const items = useMapClusters(props.markers, view, { maxZoom: CLUSTER_CLICK_MAX_ZOOM });
  const primary = useClusterLayerSync(items, props);
  const cameraAnimRef = React.useRef<number | null>(null);

  React.useEffect(
    () => () => {
      if (cameraAnimRef.current != null) cancelAnimationFrame(cameraAnimRef.current);
    },
    [],
  );

  const zoomTo = React.useCallback(
    (lat: number, lng: number, expansionZoom: number) => {
      if (!map) return;
      const zoom = clusterClickZoom(map.getZoom() ?? 12, expansionZoom);
      animateMapCamera(map, { lat, lng, zoom }, cameraAnimRef);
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

// Records the live camera on every 'idle'. A light/dark switch remounts <Map>
// (`colorScheme` is construction-time), and the remount restores this view.
function CameraTracker({
  cameraRef,
}: {
  cameraRef: React.RefObject<{ center: { lat: number; lng: number }; zoom: number } | null>;
}) {
  const map = useMap();
  React.useEffect(() => {
    if (!map) return;
    const update = () => {
      const c = map.getCenter();
      const z = map.getZoom();
      if (c && z != null) cameraRef.current = { center: { lat: c.lat(), lng: c.lng() }, zoom: z };
    };
    const listener = map.addListener('idle', update);
    return () => listener.remove();
  }, [map, cameraRef]);
  return null;
}

export function GoogleMapProvider({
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
  const isMobile = useIsMobile();
  const { resolved: themeMode } = useThemeMode();
  const apiKey = mapProviderApiKey('google-maps');
  const liveCameraRef = React.useRef<{ center: { lat: number; lng: number }; zoom: number } | null>(null);
  const popup = useMarkerPopupState({ showPopup, onSpotGroupSelect, closePopupNonce });
  const stableMarkerClick = useStableCallback(onMarkerClick);
  const stableResolveIcon = useStableCallback(resolveIcon);
  const stableResolveMarkerImage = useStableCallback(resolveMarkerImage);

  if (!apiKey) {
    return (
      <div className="flex h-full items-center justify-center rounded-lg border border-dashed">
        <div className="text-center">
          <p className="text-muted-foreground">{t('map.google_not_configured')}</p>
          <p className="mt-1 text-xs text-muted-foreground">{t('map.google_set_key')}</p>
        </div>
      </div>
    );
  }

  return (
    <APIProvider apiKey={apiKey}>
      <Map
        // colorScheme is construction-time, so a theme switch remounts via
        // this key (reuseMaps' cache key includes colorScheme). CameraTracker
        // preserves the view across the remount.
        key={`gmap-${themeMode}`}
        colorScheme={themeMode === 'dark' ? ColorScheme.DARK : ColorScheme.LIGHT}
        defaultCenter={liveCameraRef.current?.center ?? { lat: center[0], lng: center[1] }}
        defaultZoom={liveCameraRef.current?.zoom ?? zoom}
        gestureHandling="greedy"
        mapId="dpg-items-map"
        reuseMaps
        // Mobile: Map/Satellite as a dropdown (DROPDOWN_MENU = 2), not the wide
        // bar.
        mapTypeControlOptions={
          isMobile
            ? { style: 2 as google.maps.MapTypeControlStyle }
            : undefined
        }
        // Native fullscreen would hide our overlay controls; MapView provides
        // its own maximize.
        fullscreenControl={false}
        // Clicking empty map area closes any open marker popup. Marker clicks
        // do not bubble to this handler in the Google Maps API, so opening a
        // popup is not immediately undone.
        onClick={popup.closeAll}
        className="h-full w-full rounded-lg"
      >
        {/* Drives the camera only when initialViewSet is true. */}
        <MapViewController center={center} zoom={zoom} initialViewSet={initialViewSet} focusNonce={focusNonce} />
        {onViewportChange && <ViewportReporter onViewportChange={onViewportChange} />}
        <CameraTracker cameraRef={liveCameraRef} />
        <PopupRendererProvider value={renderPopup}>
          <SpotGroupRendererProvider value={renderSpotGroup}>
            <ClusterLayer
              markers={markers}
              openSpotKey={popup.openSpotKey}
              onSpotClick={popup.spotClick}
              onSpotClose={popup.closeSpot}
              activeMarkerId={popup.activeMarker?.id ?? null}
              onMarkerActivate={popup.activateMarker}
              onMarkerDeactivate={popup.deactivateMarker}
              onMarkerClick={stableMarkerClick}
              resolveIcon={stableResolveIcon}
              resolveMarkerImage={stableResolveMarkerImage}
            />
          </SpotGroupRendererProvider>
        </PopupRendererProvider>
        {/*
         * "You are here": outside clustering so it is never clustered, and
         * non-clickable. The content is shifted by SELF_MARKER_GOOGLE_OFFSET_Y
         * so AdvancedMarker's bottom-centre anchor lands on the dot's centre.
         */}
        {selfLocation && (
          <AdvancedMarker
            position={{ lat: selfLocation.lat, lng: selfLocation.lng }}
            clickable={false}
            // Explicit, since the wrapper's pointer-events when non-clickable
            // is a library default we do not rely on.
            style={{ pointerEvents: 'none' }}
            zIndex={SELF_MARKER_Z_INDEX}
            title={t('map.you_are_here_short')}
          >
            <div style={{ transform: `translateY(${SELF_MARKER_GOOGLE_OFFSET_Y}px)`, pointerEvents: 'none' }}>
              <SelfMarkerContent label={t('map.you_are_here_short')} />
            </div>
          </AdvancedMarker>
        )}
      </Map>
    </APIProvider>
  );
}

registerMapProvider({ name: 'google-maps', component: GoogleMapProvider });
