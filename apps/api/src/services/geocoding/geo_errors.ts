/**
 * The geocoding provider is misconfigured (key refused, or a plan that returns
 * no coordinates). Never cached, never retried, logged as an error, and never
 * reported as a not-found.
 */
export class GeoConfigError extends Error {
  override name = 'GeoConfigError';
}
