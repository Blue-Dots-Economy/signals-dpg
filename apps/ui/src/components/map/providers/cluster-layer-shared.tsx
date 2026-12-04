import * as React from 'react';
import { createPortal } from 'react-dom';
import type { MapMarker, MapProviderProps, OpenSpotGroup } from '@/engine/types';
import { useThemeMode } from '@/theme/mode-provider';
import type { MapClusterItem } from '../map-clusters';
import { PopupBody } from '../popup-renderer';
import { useStableCallback } from '../use-stable-callback';
import { CLUSTER_CLICK_MAX_ZOOM, resolveThemeColor } from './marker-shared';

type ResolveIcon = NonNullable<MapProviderProps['resolveIcon']>;
type ResolveMarkerImage = NonNullable<MapProviderProps['resolveMarkerImage']>;

/** What a provider's cluster layer receives from its map component. */
export interface ClusterLayerProps {
  markers: MapMarker[];
  openSpotKey: string | null;
  onSpotClick: (group: OpenSpotGroup) => void;
  onSpotClose: () => void;
  activeMarkerId: string | null;
  onMarkerActivate: (marker: MapMarker) => void;
  onMarkerDeactivate: () => void;
  onMarkerClick?: (id: string) => void;
  resolveIcon?: ResolveIcon;
  resolveMarkerImage?: ResolveMarkerImage;
}

/** Props of a provider's cluster bubble. */
export interface ClusterMarkerProps {
  item: Extract<MapClusterItem, { kind: 'cluster' }>;
  primary: string;
  onZoomTo: (lat: number, lng: number, expansionZoom: number) => void;
  onSpotClick: (group: OpenSpotGroup) => void;
  isSpotOpen: boolean;
  onSpotClose: () => void;
}

/** Props of a provider's item pin. */
export interface PointMarkerProps {
  marker: MapMarker;
  isActive: boolean;
  onClick: (marker: MapMarker) => void;
  onClose: () => void;
  onMarkerClick?: (id: string) => void;
  resolveIcon?: ResolveIcon;
  resolveMarkerImage?: ResolveMarkerImage;
}

/** The zoom a cluster click goes to: at least one level in, capped at CLUSTER_CLICK_MAX_ZOOM. */
export function clusterClickZoom(current: number, expansionZoom: number): number {
  return current >= CLUSTER_CLICK_MAX_ZOOM
    ? current
    : Math.min(Math.max(expansionZoom, current + 1), CLUSTER_CLICK_MAX_ZOOM);
}

/**
 * Closes the open pin popup or same-spot bubble once its item leaves the
 * drawn set, and returns the theme's primary colour for the bubbles.
 */
export function useClusterLayerSync(items: MapClusterItem[], props: Readonly<ClusterLayerProps>): string {
  const { activeMarkerId, onMarkerDeactivate, openSpotKey, onSpotClose } = props;
  const { resolved: themeMode } = useThemeMode();
  // Neutral gray fallback, not any network's brand colour.
  const primary = React.useMemo(() => resolveThemeColor('--primary', '#6b7280'), [themeMode]);

  React.useEffect(() => {
    if (activeMarkerId && !items.some((item) => item.kind === 'point' && item.marker.id === activeMarkerId)) {
      onMarkerDeactivate();
    }
  }, [items, activeMarkerId, onMarkerDeactivate]);

  React.useEffect(() => {
    if (openSpotKey && !items.some((item) => item.key === openSpotKey)) onSpotClose();
  }, [items, openSpotKey, onSpotClose]);

  return primary;
}

/** Draws the clustered items with a provider's own bubble and pin components. */
export function ClusterItems({
  items,
  primary,
  onZoomTo,
  layer,
  ClusterMarker,
  PointMarker,
}: Readonly<{
  items: MapClusterItem[];
  primary: string;
  onZoomTo: (lat: number, lng: number, expansionZoom: number) => void;
  layer: Readonly<ClusterLayerProps>;
  ClusterMarker: React.ComponentType<ClusterMarkerProps>;
  PointMarker: React.ComponentType<PointMarkerProps>;
}>) {
  return (
    <>
      {items.map((item) =>
        item.kind === 'cluster' ? (
          <ClusterMarker
            key={item.key}
            item={item}
            primary={primary}
            onZoomTo={onZoomTo}
            onSpotClick={layer.onSpotClick}
            isSpotOpen={layer.openSpotKey === item.key}
            onSpotClose={layer.onSpotClose}
          />
        ) : (
          <PointMarker
            key={item.key}
            marker={item.marker}
            isActive={layer.activeMarkerId === item.marker.id}
            onClick={layer.onMarkerActivate}
            onClose={layer.onMarkerDeactivate}
            onMarkerClick={layer.onMarkerClick}
            resolveIcon={layer.resolveIcon}
            resolveMarkerImage={layer.resolveMarkerImage}
          />
        ),
      )}
    </>
  );
}

const noActivation = (_marker: MapMarker) => {};

/**
 * Which pin popup or same-spot bubble is open, shared by the map providers.
 * With `showPopup` off no pin opens and a same-spot click goes to
 * `onSpotGroupSelect`; a `closePopupNonce` change closes everything.
 */
export function useMarkerPopupState({
  showPopup,
  onSpotGroupSelect,
  closePopupNonce,
}: {
  showPopup: boolean;
  onSpotGroupSelect?: (group: OpenSpotGroup) => void;
  closePopupNonce?: number;
}) {
  const [activeMarker, setActiveMarker] = React.useState<MapMarker | null>(null);
  const [openSpotKey, setOpenSpotKey] = React.useState<string | null>(null);
  const activateMarker = React.useCallback((marker: MapMarker) => {
    setOpenSpotKey(null);
    setActiveMarker(marker);
  }, []);
  const deactivateMarker = React.useCallback(() => setActiveMarker(null), []);
  const closeSpot = React.useCallback(() => setOpenSpotKey(null), []);
  const closeAll = React.useCallback(() => {
    setActiveMarker(null);
    setOpenSpotKey(null);
  }, []);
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

  const prevClosePopupNonce = React.useRef<number | undefined>(closePopupNonce);
  React.useEffect(() => {
    if (prevClosePopupNonce.current !== closePopupNonce) closeAll();
    prevClosePopupNonce.current = closePopupNonce;
  }, [closePopupNonce, closeAll]);

  return {
    activeMarker,
    openSpotKey,
    activateMarker: showPopup ? activateMarker : noActivation,
    deactivateMarker,
    closeSpot,
    closeAll,
    spotClick,
  };
}

/**
 * A pin's card on mobile: a centred overlay on <body> instead of a map popup,
 * which pushed tall cards off-screen and gave them no bounded height to scroll.
 */
export function MobilePopupOverlay({
  marker,
  onClose,
  onMarkerClick,
}: Readonly<{ marker: MapMarker; onClose: () => void; onMarkerClick?: (id: string) => void }>) {
  return createPortal(
    <div className="fixed inset-0 z-[2000] flex items-center justify-center p-3" role="dialog" aria-modal="true">
      <button type="button" aria-label="Close" className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative">
        <PopupBody marker={marker} onViewDetails={onMarkerClick} />
      </div>
    </div>,
    document.body,
  );
}
