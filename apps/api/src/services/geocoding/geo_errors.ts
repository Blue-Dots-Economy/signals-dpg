/**
 * The geocoding provider is misconfigured (key refused, or a plan that returns
 * no coordinates). Never cached, never retried, logged as an error, and never
 * reported as a not-found.
 */
export class GeoConfigError extends Error {
  override name = 'GeoConfigError';
}

/** The message and type of a caught error, as structured log fields. */
export interface GeoErrorCause {
  error: string;
  error_type: string;
}

/** The log fields for a caught geocoding error. */
export function describeGeoError(err: unknown): GeoErrorCause {
  return err instanceof Error
    ? { error: err.message, error_type: err.name }
    : { error: String(err), error_type: typeof err };
}
