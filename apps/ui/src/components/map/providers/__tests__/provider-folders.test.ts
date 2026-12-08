import { describe, it, expect } from 'vitest';
import { getRegisteredProviders } from '@/engine/map/map-registry';
import '..';

const folders = Object.keys(import.meta.glob('../*/index.tsx')).map((path) => path.split('/')[1]);

describe('provider folders', () => {
  it('registers one provider per folder, named after the folder', () => {
    expect(folders.length).toBeGreaterThan(0);
    expect([...getRegisteredProviders()].sort()).toEqual([...folders].sort());
  });
});
