/**
 * The geocoding provider is misconfigured (key refused, or a plan that returns
 * no coordinates). Never cached, never retried, logged as an error, and never
 * reported as a not-found.
 */
export class GeoConfigError extends Error {
  override name = 'GeoConfigError';
}

/**
 * The provider's hourly/daily transaction limit is spent (Mappls answers 403).
 * Never cached, never retried (it won't succeed before the limit resets),
 * logged as a warning.
 */
export class GeoQuotaError extends Error {
  override name = 'GeoQuotaError';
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

/**
 * The log level for an unavailable geocoding outcome: a misconfiguration is an
 * error, a spent provider quota a warning, anything else (timeouts, outages,
 * our own cap) info.
 */
export function geoFailureLogLevel(reason: string): 'error' | 'warn' | 'info' {
  if (reason === 'config_error') return 'error';
  if (reason === 'quota') return 'warn';
  return 'info';
}
