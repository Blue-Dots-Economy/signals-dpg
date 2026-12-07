import { describe, it, expect } from 'vitest';
import { GeocodingSecretsSchema, resolveGeocoderSettings } from '../secrets';

describe('GeocodingSecretsSchema jitter radii', () => {
  it('defaults to 100/250 when unset', () => {
    const parsed = GeocodingSecretsSchema.parse({});
    expect(parsed.PII_LOCATION_JITTER_MIN_METERS).toBe(100);
    expect(parsed.PII_LOCATION_JITTER_MAX_METERS).toBe(250);
  });

  it('coerces string env values to numbers', () => {
    const parsed = GeocodingSecretsSchema.parse({
      PII_LOCATION_JITTER_MIN_METERS: '150',
      PII_LOCATION_JITTER_MAX_METERS: '400',
    });
    expect(parsed.PII_LOCATION_JITTER_MIN_METERS).toBe(150);
    expect(parsed.PII_LOCATION_JITTER_MAX_METERS).toBe(400);
  });

  it('rejects min greater than max', () => {
    expect(() =>
      GeocodingSecretsSchema.parse({
        PII_LOCATION_JITTER_MIN_METERS: '300',
        PII_LOCATION_JITTER_MAX_METERS: '250',
      }),
    ).toThrow();
  });

  it('rejects a min below the 50m privacy floor (e.g. door precision)', () => {
    expect(() =>
      GeocodingSecretsSchema.parse({ PII_LOCATION_JITTER_MIN_METERS: '1' }),
    ).toThrow();
  });

  it('rejects a max above the 1000m ceiling (e.g. proximity-breaking)', () => {
    expect(() =>
      GeocodingSecretsSchema.parse({ PII_LOCATION_JITTER_MAX_METERS: '5000' }),
    ).toThrow();
  });

  it('accepts the boundary values 50 and 1000', () => {
    const parsed = GeocodingSecretsSchema.parse({
      PII_LOCATION_JITTER_MIN_METERS: '50',
      PII_LOCATION_JITTER_MAX_METERS: '1000',
    });
    expect(parsed.PII_LOCATION_JITTER_MIN_METERS).toBe(50);
    expect(parsed.PII_LOCATION_JITTER_MAX_METERS).toBe(1000);
  });
});

describe('GeocodingSecretsSchema cache TTLs', () => {
  it('defaults to 30 days positive / 1 hour negative when unset', () => {
    const parsed = GeocodingSecretsSchema.parse({});
    expect(parsed.GEO_CACHE_TTL_SECONDS).toBe(2592000);
    expect(parsed.GEO_CACHE_NEGATIVE_TTL_SECONDS).toBe(3600);
  });

  it('coerces string env values to numbers', () => {
    const parsed = GeocodingSecretsSchema.parse({
      GEO_CACHE_TTL_SECONDS: '600',
      GEO_CACHE_NEGATIVE_TTL_SECONDS: '120',
    });
    expect(parsed.GEO_CACHE_TTL_SECONDS).toBe(600);
    expect(parsed.GEO_CACHE_NEGATIVE_TTL_SECONDS).toBe(120);
  });

  it('accepts 0 (no caching)', () => {
    const parsed = GeocodingSecretsSchema.parse({
      GEO_CACHE_TTL_SECONDS: '0',
      GEO_CACHE_NEGATIVE_TTL_SECONDS: '0',
    });
    expect(parsed.GEO_CACHE_TTL_SECONDS).toBe(0);
    expect(parsed.GEO_CACHE_NEGATIVE_TTL_SECONDS).toBe(0);
  });

  it('rejects a negative TTL', () => {
    expect(() =>
      GeocodingSecretsSchema.parse({ GEO_CACHE_TTL_SECONDS: '-1' }),
    ).toThrow();
  });
});

describe('GeocodingSecretsSchema transient-retry (#405)', () => {
  it('defaults to 2 attempts / 300ms backoff when unset', () => {
    const parsed = GeocodingSecretsSchema.parse({});
    expect(parsed.GEO_RETRY_ATTEMPTS).toBe(2);
    expect(parsed.GEO_RETRY_BACKOFF_MS).toBe(300);
  });

  it('coerces string env values to numbers', () => {
    const parsed = GeocodingSecretsSchema.parse({
      GEO_RETRY_ATTEMPTS: '3',
      GEO_RETRY_BACKOFF_MS: '0',
    });
    expect(parsed.GEO_RETRY_ATTEMPTS).toBe(3);
    expect(parsed.GEO_RETRY_BACKOFF_MS).toBe(0);
  });

  it('rejects fewer than 1 attempt', () => {
    expect(() => GeocodingSecretsSchema.parse({ GEO_RETRY_ATTEMPTS: '0' })).toThrow();
  });

  it('rejects a negative backoff', () => {
    expect(() => GeocodingSecretsSchema.parse({ GEO_RETRY_BACKOFF_MS: '-1' })).toThrow();
  });
});

describe('GeocodingSecretsSchema resolve endpoint', () => {
  it('defaults to 1500ms / 5000 per day / signals-search-client', () => {
    const parsed = GeocodingSecretsSchema.parse({});
    expect(parsed.GEO_RESOLVE_TIMEOUT_MS).toBe(1500);
    expect(parsed.GEO_RESOLVE_DAILY_CAP).toBe(5000);
    expect(parsed.GEO_RESOLVE_CLIENT_IDS).toBe('signals-search-client');
  });

  it('rejects a non-positive timeout or cap', () => {
    expect(() => GeocodingSecretsSchema.parse({ GEO_RESOLVE_TIMEOUT_MS: '0' })).toThrow();
    expect(() => GeocodingSecretsSchema.parse({ GEO_RESOLVE_DAILY_CAP: '0' })).toThrow();
  });
});

describe('resolveGeocoderSettings', () => {
  it('keeps the old rule with a warning when MAP_PROVIDER is unset', () => {
    const google = resolveGeocoderSettings({ GOOGLE_GEOCODING_API_KEY: 'g' });
    expect(google).toMatchObject({ provider: 'google-maps', apiKey: 'g' });
    expect(google.warnings[0]).toMatch(/MAP_PROVIDER is unset/);
    expect(resolveGeocoderSettings({}).provider).toBe('leaflet');
  });

  it('uses MAP_PROVIDER_API_KEY over the old Google key', () => {
    expect(
      resolveGeocoderSettings({
        MAP_PROVIDER: 'google-maps',
        MAP_PROVIDER_API_KEY: 'new',
        GOOGLE_GEOCODING_API_KEY: 'old',
      }).apiKey,
    ).toBe('new');
  });

  it('reads MAP_GEOCODER_URL, then PHOTON_URL, and warns on the public server', () => {
    expect(
      resolveGeocoderSettings({ MAP_PROVIDER: 'leaflet', MAP_GEOCODER_URL: 'https://p.example' }),
    ).toMatchObject({ photonUrl: 'https://p.example', warnings: [] });
    expect(resolveGeocoderSettings({ MAP_PROVIDER: 'leaflet', PHOTON_URL: 'https://old.example' }).photonUrl).toBe(
      'https://old.example',
    );
    expect(resolveGeocoderSettings({ MAP_PROVIDER: 'leaflet' }).warnings[0]).toMatch(/public Photon/);
  });

  it('warns when MAP_PROVIDER is set and an old name still supplies the value', () => {
    expect(
      resolveGeocoderSettings({ MAP_PROVIDER: 'google-maps', GOOGLE_GEOCODING_API_KEY: 'old' }).warnings,
    ).toEqual(['GOOGLE_GEOCODING_API_KEY is deprecated; set MAP_PROVIDER_API_KEY instead.']);
    expect(
      resolveGeocoderSettings({ MAP_PROVIDER: 'leaflet', PHOTON_URL: 'https://old.example' }).warnings,
    ).toEqual(['PHOTON_URL is deprecated; set MAP_GEOCODER_URL instead.']);
  });

  it('does not warn about an old name the new one overrides or the provider ignores', () => {
    expect(
      resolveGeocoderSettings({
        MAP_PROVIDER: 'google-maps',
        MAP_PROVIDER_API_KEY: 'new',
        GOOGLE_GEOCODING_API_KEY: 'old',
        PHOTON_URL: 'https://old.example',
      }).warnings,
    ).toEqual([]);
    expect(
      resolveGeocoderSettings({
        MAP_PROVIDER: 'leaflet',
        MAP_GEOCODER_URL: 'https://p.example',
        PHOTON_URL: 'https://old.example',
      }).warnings,
    ).toEqual([]);
  });

  it('passes GEOCODING_COUNTRY upper-cased, unset when blank', () => {
    expect(resolveGeocoderSettings({ MAP_PROVIDER: 'mappls', GEOCODING_COUNTRY: 'in' }).country).toBe('IN');
    expect(resolveGeocoderSettings({ MAP_PROVIDER: 'mappls' }).country).toBeUndefined();
  });

  it('treats a blank MAP_PROVIDER as unset', () => {
    expect(GeocodingSecretsSchema.parse({ MAP_PROVIDER: ' ' }).MAP_PROVIDER).toBeUndefined();
  });
});

describe('GEO_PLACE_TIMEOUT_MS', () => {
  it('defaults to 4000 ms and reads a set value', () => {
    expect(GeocodingSecretsSchema.parse({}).GEO_PLACE_TIMEOUT_MS).toBe(4000);
    expect(GeocodingSecretsSchema.parse({ GEO_PLACE_TIMEOUT_MS: '2500' }).GEO_PLACE_TIMEOUT_MS).toBe(2500);
  });
});

describe('GEO_PLACE_DAILY_CAP', () => {
  it('is optional: unset or blank means no cap, a set value is read', () => {
    expect(GeocodingSecretsSchema.parse({}).GEO_PLACE_DAILY_CAP).toBeUndefined();
    expect(GeocodingSecretsSchema.parse({ GEO_PLACE_DAILY_CAP: '' }).GEO_PLACE_DAILY_CAP).toBeUndefined();
    expect(GeocodingSecretsSchema.parse({ GEO_PLACE_DAILY_CAP: '5000' }).GEO_PLACE_DAILY_CAP).toBe(5000);
  });
});
