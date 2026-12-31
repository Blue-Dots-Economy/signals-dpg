import * as React from 'react';
import { useQueries } from '@tanstack/react-query';
import { fetchNetworkMarkers, MAP_FETCH_LIMIT, type ExchangeScope } from '@/lib/network-api';
import type { Marker, MarkersResponse } from '@/lib/network-api';
import type { DotNetworkSchema, DotNetworkDomain, MapViewport } from '@/engine/types';
import { queryKeys } from '@/lib/query-keys';
import { snapViewportForKey, shouldRefetch, clampBbox, expandBboxForFetch } from '@/lib/map-viewport-snap';
import type { RawBbox } from '@/lib/map-viewport-snap';
import { MARKER_CAP } from '@/lib/map-caps';
import { resolveFacetFieldLabels } from '@/lib/facet-fields';

// Design: docs/architecture/ui-map-markers-refetch.md
// Markers are cached ~90s client-side; `cache_ttl_seconds` sends the same
// intent to the server's cache.
const MAP_STALE_TIME_MS = 90 * 1000;

/** True when any of an item's locations falls inside `bbox`. */
function markerInBbox(
  m: Marker,
  bbox: { minLat: number; minLng: number; maxLat: number; maxLng: number },
): boolean {
  const crossesMeridian = bbox.minLng > bbox.maxLng;
  return (m.item_locations ?? []).some(
    (l) =>
      l.lat >= bbox.minLat &&
      l.lat <= bbox.maxLat &&
      (crossesMeridian
        ? l.lng >= bbox.minLng || l.lng <= bbox.maxLng
        : l.lng >= bbox.minLng && l.lng <= bbox.maxLng),
  );
}
const MAP_CACHE_TTL_SECONDS = 90;

// Radius-path cache key only: the cell is ~half the bucketed radius, so a pan
// of up to about half a screen reuses the entry and a zoom refetches. The
// request itself always sends the real, unrounded viewport.
const RADIUS_BUCKET_STEP_METERS = 500;
const METERS_PER_DEG_LAT = 111_320;

function bucketRadius(radiusMeters: number): number {
  return Math.round(radiusMeters / RADIUS_BUCKET_STEP_METERS) * RADIUS_BUCKET_STEP_METERS;
}

/**
 * Bucket a viewport into stable integer cell indices for the cache key. The
 * cell size is ~half the (bucketed) radius, so small pans reuse the entry while
 * real moves/zooms produce a new key.
 */
function viewportBuckets(v: MapViewport): {
  latBucket: number;
  lngBucket: number;
  radiusBucket: number;
} {
  const radiusBucket = bucketRadius(v.radiusMeters);
  const cellMeters = Math.max(radiusBucket / 2, RADIUS_BUCKET_STEP_METERS);
  const latStepDeg = cellMeters / METERS_PER_DEG_LAT;
  const cosLat = Math.cos((v.lat * Math.PI) / 180) || 1;
  const lngStepDeg = cellMeters / (METERS_PER_DEG_LAT * cosLat);
  return {
    latBucket: Math.round(v.lat / latStepDeg),
    lngBucket: Math.round(v.lng / lngStepDeg),
    radiusBucket,
  };
}

interface UseMapMarkersResult {
  markers: Marker[];
  total: number;
  partial: boolean;
  /**
   * Whether any active domain sent fewer markers than its `meta.total`. Drives
   * the refetch decision and the over-dense "N+ in this area" indicator.
   */
  truncated: boolean;
  isLoading: boolean;
  /** True when a domain's markers request failed, as opposed to an empty area. */
  isError: boolean;
}

/** Outcome of the last completed bbox fetch. */
interface HeldBboxState {
  /** The area the last fetch requested (the view padded by `expandBboxForFetch`). */
  bbox: RawBbox;
  /** Whether any domain's last fetch sent fewer markers than its `meta.total`. */
  truncated: boolean;
  /**
   * Whether that fetch returned no markers. An empty held result is always
   * refetched: every later viewport sits inside the padded bbox, so a held
   * empty set would strand the map blank until a reload.
   */
  empty: boolean;
}

/**
 * Fetches map markers (`/network/item/markers`) for the visible domains within
 * a viewport, one cached query per domain.
 *
 * `filters` are facet filters (`item_state.*`) and `search` is the top-bar
 * free-text query, sent as `q` (matches public `item_state` fields within the
 * viewport). `verified` keeps only Verified profiles. All are part of the query key.
 */
export function useMapMarkers(
  network: DotNetworkSchema | null,
  domains: DotNetworkDomain[],
  viewport: MapViewport | null,
  filters: Record<string, unknown> = {},
  search: string = '',
  verified: boolean = false,
  // Blue Dots exchange: own markers only or copies only; part of the key.
  exchangeScope?: Exclude<ExchangeScope, 'all'>,
): UseMapMarkersResult {
  const q = search.trim();
  const active = network && viewport ? domains : [];

  // Route each active facet to the domains that can honour it. The server drops
  // an undeclared or private facet silently, so sending it to a domain without
  // that field would return that domain unfiltered. A domain that cannot
  // satisfy every active facet is not fetched at all.
  const facetRouting = React.useMemo(() => {
    const activeFields = Object.keys(filters);
    return new Map(
      active.map((domain) => {
        if (activeFields.length === 0) return [domain.id, { filters: {}, satisfiable: true }];
        const declared = resolveFacetFieldLabels([domain]);
        const applicable: Record<string, unknown> = {};
        let satisfiable = true;
        for (const field of activeFields) {
          if (field in declared) applicable[field] = filters[field];
          else satisfiable = false;
        }
        return [domain.id, { filters: applicable, satisfiable }];
      }),
    );
  }, [active, filters]);

  const rawBbox: RawBbox | null =
    viewport &&
    viewport.minLat !== undefined &&
    viewport.minLng !== undefined &&
    viewport.maxLat !== undefined &&
    viewport.maxLng !== undefined
      ? // Clamp first: a zoomed-out provider reports bounds beyond ±180° / ±90°,
        // which the markers endpoint rejects with a 400.
        clampBbox({
          minLat: viewport.minLat,
          minLng: viewport.minLng,
          maxLat: viewport.maxLat,
          maxLng: viewport.maxLng,
        })
      : null;

  // Written only from the effect below, so it reflects the last completed fetch.
  const heldRef = React.useRef<HeldBboxState | null>(null);
  const needsRefetch = !rawBbox
    ? false
    : !heldRef.current
      ? true // no prior fetch to compare against — must fetch
      : heldRef.current.empty ||
        shouldRefetch({
          newBbox: rawBbox,
          paddedBbox: heldRef.current.bbox,
          lastTruncated: heldRef.current.truncated,
        });
  let effectiveBbox: RawBbox | null = null;
  if (rawBbox && !needsRefetch) effectiveBbox = heldRef.current!.bbox;
  else if (rawBbox) effectiveBbox = heldRef.current?.truncated ? rawBbox : expandBboxForFetch(rawBbox);
  const effectiveIsPadded = rawBbox !== null && effectiveBbox !== rawBbox;

  const limit = effectiveBbox ? MARKER_CAP : MAP_FETCH_LIMIT;

  // A contained zoom-in can snap to the same grid cell as the held bbox and
  // leave the key unchanged. `bboxToken` is bumped once per new raw bbox while
  // the held result is truncated or empty, forcing a new key. Not bumped before
  // the first fetch settles, so initial viewport reports still dedupe. The
  // compare-then-write on refs is idempotent under StrictMode's double render.
  const bboxTokenRef = React.useRef(0);
  const lastRawBboxKeyRef = React.useRef<string | null | undefined>(undefined);
  if (rawBbox) {
    const rawBboxKey = `${rawBbox.minLat},${rawBbox.minLng},${rawBbox.maxLat},${rawBbox.maxLng}`;
    if (rawBboxKey !== lastRawBboxKeyRef.current) {
      lastRawBboxKeyRef.current = rawBboxKey;
      if (heldRef.current?.truncated === true || heldRef.current?.empty === true) {
        bboxTokenRef.current += 1;
      }
    }
  }

  const snappedKey = effectiveBbox ? snapViewportForKey(effectiveBbox) : null;
  // Radius-bucket key for radius-only viewports.
  const buckets = viewport && !snappedKey ? viewportBuckets(viewport) : null;
  const latBucket = buckets?.latBucket ?? null;
  const lngBucket = buckets?.lngBucket ?? null;
  const radiusBucket = buckets?.radiusBucket ?? null;

  const results = useQueries({
    queries: active.map((domain) => {
      const itemTypeKeys = domain.item_schemas ? Object.keys(domain.item_schemas) : [];
      const itemType = itemTypeKeys.length > 0 ? itemTypeKeys[0] : 'profile';
      // Per-domain filters, so the key matches what is sent.
      const routed = facetRouting.get(domain.id) ?? { filters: {}, satisfiable: true };
      const domainFilters = routed.filters;
      const keyFilters = snappedKey
        ? {
            snappedBbox: snappedKey.snappedBbox,
            bboxToken: bboxTokenRef.current,
            filters: domainFilters,
            satisfiable: routed.satisfiable,
            q,
            verified,
            limit,
            exchangeScope: exchangeScope ?? null,
          }
        : {
            latBucket,
            lngBucket,
            radiusBucket,
            filters: domainFilters,
            satisfiable: routed.satisfiable,
            q,
            verified,
            limit,
            exchangeScope: exchangeScope ?? null,
          };
      return {
        queryKey: queryKeys.markers(network!.id, domain.id, keyFilters),
        queryFn: async ({ signal }: { signal: AbortSignal }) =>
          fetchNetworkMarkers(
            {
              item_network: network!.id,
              item_domain: domain.id,
              item_type: itemType,
              // Bbox and radius are mutually exclusive on the server. Uses
              // `effectiveBbox` so the request and its key agree.
              ...(effectiveBbox
                ? {
                    min_lat: effectiveBbox.minLat,
                    min_lng: effectiveBbox.minLng,
                    max_lat: effectiveBbox.maxLat,
                    max_lng: effectiveBbox.maxLng,
                  }
                : {
                    item_latitude: viewport!.lat,
                    item_longitude: viewport!.lng,
                    radius_meters: viewport!.radiusMeters,
                  }),
              ...(Object.keys(domainFilters).length > 0 ? { item_state: domainFilters } : {}),
              ...(q ? { q } : {}),
              ...(verified ? { verified } : {}),
              limit,
              cache_ttl_seconds: MAP_CACHE_TTL_SECONDS,
              ...(exchangeScope ? { exchange_scope: exchangeScope } : {}),
            },
            signal,
          ),
        staleTime: MAP_STALE_TIME_MS,
        structuralSharing: false,
        // Skipped rather than sent, because the server would drop the facet
        // and return this domain's pins unfiltered.
        enabled: routed.satisfiable,
      };
    }),
  });

  // useQueries starts a new observer per key, so placeholderData cannot carry the last answer across a pan.
  const lastDataRef = React.useRef(new Map<string, { search: string; data: MarkersResponse }>());
  const dataList = results.map((r, i) => {
    const domainId = active[i].id;
    const routed = facetRouting.get(domainId) ?? { filters: {}, satisfiable: true };
    const search = JSON.stringify([routed.filters, q, routed.satisfiable, verified]);
    if (r.data) {
      lastDataRef.current.set(domainId, { search, data: r.data });
      return r.data;
    }
    const last = lastDataRef.current.get(domainId);
    return !r.isError && last?.search === search ? last.data : undefined;
  });
  const markersRef = React.useRef<{ data: Array<MarkersResponse | undefined>; markers: Marker[] } | null>(null);
  const dataChanged =
    markersRef.current === null ||
    markersRef.current.data.length !== dataList.length ||
    dataList.some((d, i) => d !== markersRef.current!.data[i]);
  if (dataChanged) {
    markersRef.current = { data: dataList, markers: dataList.flatMap((d) => d?.markers ?? []) };
  }
  const markers = markersRef.current!.markers;
  const dataSignature = results.map((r) => `${r.status}:${r.dataUpdatedAt}`).join('|');

  // The bbox the user is looking at, which can differ from the one last fetched.
  const shownBbox =
    viewport?.minLat !== undefined &&
    viewport.minLng !== undefined &&
    viewport.maxLat !== undefined &&
    viewport.maxLng !== undefined
      ? {
          minLat: viewport.minLat,
          minLng: viewport.minLng,
          maxLat: viewport.maxLat,
          maxLng: viewport.maxLng,
        }
      : null;
  const shownBboxSignature = shownBbox
    ? `${shownBbox.minLat},${shownBbox.minLng},${shownBbox.maxLat},${shownBbox.maxLng}`
    : null;

  const summary = React.useMemo(() => {
    let total = 0;
    let partial = false;
    let truncated = false;
    for (const data of dataList) {
      if (!data) continue;
      partial = partial || data.meta.partial;
      // The server may cap below `limit`, so compare with what actually arrived.
      truncated = truncated || data.meta.total > data.markers.length;
      // For a capped answer this on-screen count is a lower bound; the caller shows it as "N+".
      total += shownBbox
        ? data.markers.filter((m) => markerInBbox(m, shownBbox)).length
        : data.meta.total;
    }
    return { total, partial, truncated };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- markers identity tracks the data; shownBboxSignature is the other input
  }, [markers, shownBboxSignature]);

  const effectiveBboxSignature = effectiveBbox
    ? `${effectiveBbox.minLat},${effectiveBbox.minLng},${effectiveBbox.maxLat},${effectiveBbox.maxLng}`
    : null;
  const [, rerenderForUnpaddedFetch] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    if (!effectiveBbox || results.length === 0) return;
    if (results.some((r) => r.isLoading || r.isError)) return;
    if (!results.some((r) => r.data)) return;
    heldRef.current = {
      bbox: effectiveBbox,
      truncated: summary.truncated,
      empty: markers.length === 0,
    };
    // A capped answer for the padded area may have left out listings on screen; fetch the view alone.
    if (summary.truncated && effectiveIsPadded) rerenderForUnpaddedFetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- effectiveBboxSignature + dataSignature capture the identity of effectiveBbox/results for this effect
  }, [effectiveBboxSignature, dataSignature, summary.truncated]);

  return {
    markers,
    ...summary,
    isLoading: results.some((r) => r.isLoading),
    isError: results.some((r) => r.isError),
  };
}
