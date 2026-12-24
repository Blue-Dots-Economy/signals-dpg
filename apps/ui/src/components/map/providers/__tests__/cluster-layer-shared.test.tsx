import { describe, it, expect, vi } from 'vitest';
import { act, render, renderHook, screen, fireEvent } from '@testing-library/react';
import type { MapMarker } from '@/engine/types';
import { CLUSTER_CLICK_MAX_ZOOM } from '../marker-shared';
import { clusterClickZoom, MobilePopupOverlay, popupPanY, useMarkerPopupState } from '../cluster-layer-shared';

const marker: MapMarker = { id: 'a', lat: 1, lng: 2, label: 'Item a', data: {}, precision: 'exact', domain: 'job' };
const group = { key: 'g1', count: 2, breakdown: [], exact: true, bounds: { minLat: 0, minLng: 0, maxLat: 0, maxLng: 0 } };

describe('clusterClickZoom', () => {
  it('zooms at least one level in, up to the cap', () => {
    expect(clusterClickZoom(5, 3)).toBe(6);
    expect(clusterClickZoom(5, 9)).toBe(9);
    expect(clusterClickZoom(CLUSTER_CLICK_MAX_ZOOM - 1, 99)).toBe(CLUSTER_CLICK_MAX_ZOOM);
    expect(clusterClickZoom(CLUSTER_CLICK_MAX_ZOOM + 1, 3)).toBe(CLUSTER_CLICK_MAX_ZOOM + 1);
  });
});

describe('useMarkerPopupState', () => {
  it('opens one thing at a time and closes all on a nonce change', () => {
    const { result, rerender } = renderHook((nonce: number) =>
      useMarkerPopupState({ showPopup: true, closePopupNonce: nonce }), { initialProps: 1 });
    act(() => result.current.spotClick(group));
    expect(result.current.openSpotKey).toBe('g1');
    act(() => result.current.activateMarker(marker));
    expect(result.current.activeMarker?.id).toBe('a');
    expect(result.current.openSpotKey).toBeNull();
    rerender(2);
    expect(result.current.activeMarker).toBeNull();
  });

  it('with showPopup off, opens nothing and hands spot clicks to onSpotGroupSelect', () => {
    const onSpotGroupSelect = vi.fn();
    const { result } = renderHook(() => useMarkerPopupState({ showPopup: false, onSpotGroupSelect }));
    act(() => result.current.activateMarker(marker));
    act(() => result.current.spotClick(group));
    expect(result.current.activeMarker).toBeNull();
    expect(result.current.openSpotKey).toBeNull();
    expect(onSpotGroupSelect).toHaveBeenCalledWith(group);
  });
});

describe('MobilePopupOverlay', () => {
  it('shows the card over the page and closes on the backdrop', () => {
    const onClose = vi.fn();
    render(<MobilePopupOverlay marker={marker} onClose={onClose} />);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('popupPanY', () => {
  const rect = (top: number, bottom: number) => ({ top, bottom }) as DOMRect;
  it('is 0 when the card fits', () => {
    expect(popupPanY(rect(0, 500), rect(100, 300))).toBe(0);
  });
  it('reveals a clipped top first', () => {
    expect(popupPanY(rect(100, 500), rect(40, 600))).toBe(-76);
  });
  it('reveals a clipped bottom', () => {
    expect(popupPanY(rect(0, 500), rect(200, 560))).toBe(76);
  });
});
