import { describe, it, expect, vi } from 'vitest';
import { pickPoint, pickPointForForm } from './pick-point';
import { GeoConfigError } from './geo-config-error';
import type { GeoProvider } from './types';

const suggest = vi.fn(() => Promise.resolve([]));

describe('pickPoint', () => {
  it('returns the suggestion coordinates without calling resolve', async () => {
    const resolve = vi.fn();
    const provider: GeoProvider = { suggest, resolve };
    expect(await pickPoint(provider, { label: 'A', lat: 1, lng: 2 })).toEqual({ lat: 1, lng: 2 });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('asks the provider to resolve a suggestion without coordinates', async () => {
    const signal = new AbortController().signal;
    const resolve = vi.fn(() => Promise.resolve({ lat: 3, lng: 4 }));
    const s = { label: 'B', ref: 'ELOC1' };
    expect(await pickPoint({ suggest, resolve }, s, signal)).toEqual({ lat: 3, lng: 4 });
    expect(resolve).toHaveBeenCalledWith(s, signal);
  });

  it('returns null when the provider cannot resolve', async () => {
    const resolve = vi.fn(() => Promise.resolve(null));
    expect(await pickPoint({ suggest, resolve }, { label: 'C', ref: 'X' })).toBeNull();
  });

  it('returns null for a suggestion without coordinates when the provider has no resolve', async () => {
    expect(await pickPoint({ suggest }, { label: 'D' })).toBeNull();
  });
});

describe('pickPointForForm', () => {
  it('keeps the pick without a point on a configuration error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = { suggest: vi.fn(), resolve: vi.fn().mockRejectedValue(new GeoConfigError('no coordinates')) };
    expect(await pickPointForForm(provider, { label: 'A', ref: 'ELOC01' })).toBeNull();
    expect(error).toHaveBeenCalled();
  });

  it('rethrows other errors', async () => {
    const provider = { suggest: vi.fn(), resolve: vi.fn().mockRejectedValue(new Error('boom')) };
    await expect(pickPointForForm(provider, { label: 'A', ref: 'ELOC01' })).rejects.toThrow('boom');
  });
});
