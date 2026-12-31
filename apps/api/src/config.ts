import {
  assertCreateTestOtpSafe,
  assertKeycloakConfigured,
  assertOpaConfiguredForForwarding,
  parseDefaultAggregators,
  parseKeycloakAcceptedClientIds,
  parseKeycloakForwardedClients,
  parseServedDomains,
  parseLoginChannels,
  parseUiHostBindings,
  resolveGeocoderSettings,
} from '@dpg/config';
import { loadEnv } from '@/env';
import { findGeocoder } from '@/services/geocoding/geocoders';

export const {
  instance,
  api,
  auth,
  keycloak,
  databases,
  matchScore,
  notification,
  networkRuntime,
  schemaRegistry,
  geocoding,
  signalsSearch,
  verification,
} = loadEnv();

// Fails hard in production, warns elsewhere, if CREATE_TEST_OTP is on.
assertCreateTestOtpSafe(instance.INSTANCE_ENV, auth.CREATE_TEST_OTP);

// Refuses to boot without the required Keycloak settings.
assertKeycloakConfigured(auth.AUTH_PROVIDER, keycloak);
assertOpaConfiguredForForwarding(keycloak);

export const apiConfig = {
  domain: api.API_DOMAIN,
  port: api.API_PORT,
  served_domains: parseServedDomains(networkRuntime.SERVED_DOMAINS),
  default_aggregators: parseDefaultAggregators(networkRuntime.DEFAULT_AGGREGATORS),
  network_config_source: networkRuntime.NETWORK_CONFIG_SOURCE,
  network_config_local_file: networkRuntime.NETWORK_CONFIG_LOCAL_FILE,
  network_config_urls: networkRuntime.NETWORK_CONFIG_URLS,
  consent_config_source: networkRuntime.CONSENT_CONFIG_SOURCE,
  consent_support_email: networkRuntime.CONSENT_SUPPORT_EMAIL,
  allow_extra_schema_data: networkRuntime.ALLOW_EXTRA_SCHEMA_DATA,
  bulk_max_items: networkRuntime.BULK_MAX_ITEMS,
  markers_max_limit: networkRuntime.MARKERS_MAX_LIMIT,
  export_max_rows: networkRuntime.EXPORT_MAX_ROWS,
  export_timezone: networkRuntime.EXPORT_TIMEZONE,
  export_rate_limit_per_hour: networkRuntime.EXPORT_RATE_LIMIT_PER_HOUR,
  max_wards_per_guardian: networkRuntime.MAX_WARDS_PER_GUARDIAN,
  minor_bulk_actions_enabled: networkRuntime.MINOR_BULK_ACTIONS_ENABLED,
  minor_sessions_enabled: networkRuntime.MINOR_SESSIONS_ENABLED,
  max_profiles_per_user: networkRuntime.MAX_PROFILES_PER_USER,
  schema_registry_url: schemaRegistry.SCHEMA_REGISTRY_URL,
  peer_fetch_timeout_ms: networkRuntime.PEER_FETCH_TIMEOUT_MS,
  schema_cache_warmup_enabled: networkRuntime.SCHEMA_CACHE_WARMUP_ENABLED,
};

/**
 * Inverted host bindings (domain -> portal origin), parsed once at boot. The
 * warnings are logged by `buildApp`, which is the first point a logger exists.
 */
export const uiHostBindings = parseUiHostBindings(notification.UI_HOST_BINDINGS);

export const verificationConfig = {
  hash_key: verification.VERIFICATION_HASH_KEY,
  did_host: verification.VERIFICATION_DID_HOST,
  did_fetch_base_url: verification.VERIFICATION_DID_FETCH_BASE_URL,
  hash_key_version: 1,
  normalisation_version: 1,
};

export const peerConfig = {
  shared_secret: networkRuntime.INSTANCE_SHARED_SECRET,
  auth_mode: networkRuntime.PEER_AUTH_MODE,
  token_window_seconds: 300,
};

export const authConfig = {
  secret: auth.AUTH_SECRET,
  middleware_enabled:
    instance.INSTANCE_ENV === 'development'
      ? auth.AUTH_MIDDLEWARE_ENABLED
      : true,
  create_test_otp: auth.CREATE_TEST_OTP,
  allow_self_signup: auth.SELF_SIGNUP_MODE === 'allowed',
  login_channels: parseLoginChannels(auth.LOGIN_CHANNELS),
  /** Accepted phone countries from `PHONE_COUNTRIES`; the first is the default. */
  phone_countries: auth.PHONE_COUNTRIES,
  // Identity provider. Read this; never re-parse process.env.
  provider: auth.AUTH_PROVIDER,
  /** Always `true`: Keycloak is the only provider. Kept because call sites read it. */
  keycloak_enabled: true,
  /**
   * Acting-org authorisation source. The header selects the org in every mode;
   * this only decides whether it must fall inside the token's grant.
   */
  acting_org_source: auth.ACTING_ORG_SOURCE,
  /** Check the grant when the token carries one. */
  acting_org_claim_enforced: auth.ACTING_ORG_SOURCE !== 'header',
  /** Refuse acting-org routes for a token with no grant at all. */
  acting_org_claim_required: auth.ACTING_ORG_SOURCE === 'claim_required',
  /** Service principals allowed to move a profile's custodian; empty refuses all. */
  custodian_move_client_ids: parseKeycloakAcceptedClientIds(auth.CUSTODIAN_MOVE_CLIENT_IDS),
  /** Service clients limited to `narrowed_service` routes; empty means none. */
  service_narrowed_client_ids: parseKeycloakAcceptedClientIds(auth.SERVICE_NARROWED_CLIENT_IDS),
  /** Per-org requests per minute for a narrowed service client. */
  qr_rate_limit_per_minute: auth.QR_RATE_LIMIT_PER_MINUTE,
  /** Voice fence rollout (#1050): `off`, `log` (would-be refusals logged) or `enforce`. */
  voice_fence_mode: auth.VOICE_FENCE_MODE,
  /** Service principals treated as voice bots; empty means none. */
  voice_client_ids: parseKeycloakAcceptedClientIds(auth.VOICE_CLIENT_IDS),
  /** Requests per minute for each voice principal. */
  voice_rate_limit_per_minute: auth.VOICE_RATE_LIMIT_PER_MINUTE,
  /** Distinct caller numbers per voice principal per hour before a warning. */
  voice_numbers_alert_per_hour: auth.VOICE_NUMBERS_ALERT_PER_HOUR,
  /** Distinct caller numbers per voice principal per hour before `/api/v1/voice` refuses new ones. */
  voice_numbers_max_per_hour: auth.VOICE_NUMBERS_MAX_PER_HOUR,
};

/**
 * Keycloak connection settings and the two derived URLs:
 *
 * - `issuer` is browser-facing and must equal the `iss` claim byte-for-byte.
 * - `internal_base_url` is what this process dials for JWKS / Admin REST; in
 *   containers that is a service name, not the public hostname.
 *
 * The `?? ''` fallbacks only satisfy the optional schema types:
 * `assertKeycloakConfigured` rejects a missing URL at boot.
 */
const keycloakBaseUrl = (keycloak.KEYCLOAK_BASE_URL ?? '').replace(/\/$/, '');
const keycloakInternalBaseUrl = (
  keycloak.KEYCLOAK_INTERNAL_BASE_URL ?? keycloak.KEYCLOAK_BASE_URL ?? ''
).replace(/\/$/, '');

export const keycloakConfig = {
  base_url: keycloakBaseUrl,
  internal_base_url: keycloakInternalBaseUrl,
  realm: keycloak.KEYCLOAK_REALM,
  issuer: keycloakBaseUrl
    ? `${keycloakBaseUrl}/realms/${keycloak.KEYCLOAK_REALM}`
    : '',
  jwks_uri: keycloakInternalBaseUrl
    ? `${keycloakInternalBaseUrl}/realms/${keycloak.KEYCLOAK_REALM}/protocol/openid-connect/certs`
    : '',
  ui_client_id: keycloak.KEYCLOAK_UI_CLIENT_ID,
  api_client_id: keycloak.KEYCLOAK_API_CLIENT_ID,
  api_client_secret: keycloak.KEYCLOAK_API_CLIENT_SECRET,
  /**
   * Every client whose tokens pass the audience gate — the union of the human
   * and service lists. `verifyKeycloakToken` checks membership here; which of
   * the two lists a client is in then decides whether it may take the human
   * path or the service path (see resolve_session.ts).
   */
  accepted_client_ids: [
    ...new Set([
      ...parseKeycloakAcceptedClientIds(keycloak.KEYCLOAK_ACCEPTED_CLIENT_IDS),
      ...parseKeycloakAcceptedClientIds(keycloak.KEYCLOAK_SERVICE_CLIENT_IDS),
    ]),
  ],
  /** Human/session clients only. */
  session_client_ids: parseKeycloakAcceptedClientIds(
    keycloak.KEYCLOAK_ACCEPTED_CLIENT_IDS
  ),
  /** Integrating-DPG clients allowed to use client-credentials service auth. */
  service_client_ids: parseKeycloakAcceptedClientIds(
    keycloak.KEYCLOAK_SERVICE_CLIENT_IDS
  ),
  /**
   * Realm roles a human token must carry one of, on top of the client
   * allowlist. Empty disables the check (see the env comment).
   */
  required_realm_roles: parseKeycloakAcceptedClientIds(
    keycloak.KEYCLOAK_REQUIRED_REALM_ROLES
  ),
  /**
   * User clients whose tokens a DPG may forward, each paired with the service
   * client it runs as (#1054). In neither list above; `verifyKeycloakToken`
   * admits these only with `aud` naming `api_client_id`.
   */
  forwarded_clients: parseKeycloakForwardedClients(keycloak.KEYCLOAK_FORWARDED_CLIENTS, {
    session: parseKeycloakAcceptedClientIds(keycloak.KEYCLOAK_ACCEPTED_CLIENT_IDS),
    service: parseKeycloakAcceptedClientIds(keycloak.KEYCLOAK_SERVICE_CLIENT_IDS),
  }),
  /**
   * Voice bots that sign in on `/api/v1/voice`. A client that can also call the
   * other routes is left out: a voice key must work on the voice routes only.
   */
  voice_client_ids: parseKeycloakAcceptedClientIds(auth.VOICE_CLIENT_IDS).filter(
    (id) =>
      ![keycloak.KEYCLOAK_ACCEPTED_CLIENT_IDS, keycloak.KEYCLOAK_SERVICE_CLIENT_IDS].some((list) =>
        parseKeycloakAcceptedClientIds(list).includes(id),
      ),
  ),
  jwks_cache_max_age_ms: keycloak.KEYCLOAK_JWKS_CACHE_MAX_AGE_MS,
  clock_tolerance_seconds: keycloak.KEYCLOAK_CLOCK_TOLERANCE_SECONDS,
};

/**
 * Normalize a comma-separated email list: split on commas, trim, drop empties
 * and rejoin with ", " (a form nodemailer accepts for multiple addresses).
 * Returns undefined when nothing usable remains.
 */
function normalizeEmailList(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const list = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return list.length ? list.join(', ') : undefined;
}

export const supportConfig = {
  recipients: normalizeEmailList(notification.SUPPORT_EMAIL),
  cc: normalizeEmailList(notification.SUPPORT_CC_EMAIL),
  // "Sub-domain link" surfaced in the support subject line.
  linkBaseUrl: notification.FRONTEND_BASE_URL,
  // "Team <name>" sign-off. Uses the instance name because no brand short
  // name is available synchronously in config.
  teamName: instance.INSTANCE_NAME,
  // Attachment budget, also served to the UI so its validation matches.
  attachmentMaxTotalBytes: notification.SUPPORT_ATTACHMENT_MAX_TOTAL_BYTES,
  attachmentMaxFiles: notification.SUPPORT_ATTACHMENT_MAX_FILES,
};

// Refuses to boot on an invalid map provider setup. The warnings are logged by
// `buildApp`, which is the first point a logger exists.
const geocoder = resolveGeocoderSettings(geocoding);

// An unknown or misconfigured provider stops startup.
findGeocoder(geocoder);

export const geocodingConfig = {
  provider: geocoder.provider,
  api_key: geocoder.apiKey,
  photon_url: geocoder.photonUrl,
  country: geocoding.GEOCODING_COUNTRY,
  boundary_path: geocoding.GEOCODING_BOUNDARY_PATH,
  jitter_min_meters: geocoding.PII_LOCATION_JITTER_MIN_METERS,
  jitter_max_meters: geocoding.PII_LOCATION_JITTER_MAX_METERS,
  cache_ttl_seconds: geocoding.GEO_CACHE_TTL_SECONDS,
  cache_negative_ttl_seconds: geocoding.GEO_CACHE_NEGATIVE_TTL_SECONDS,
  retry_attempts: geocoding.GEO_RETRY_ATTEMPTS,
  retry_backoff_ms: geocoding.GEO_RETRY_BACKOFF_MS,
  resolve_timeout_ms: geocoding.GEO_RESOLVE_TIMEOUT_MS,
  resolve_daily_cap: geocoding.GEO_RESOLVE_DAILY_CAP,
  resolve_client_ids: parseKeycloakAcceptedClientIds(geocoding.GEO_RESOLVE_CLIENT_IDS),
  create_daily_cap: geocoding.GEO_CREATE_DAILY_CAP,
  warnings: geocoder.warnings,
};

export const matchScoreConfig = {
  provider: matchScore.MATCH_SCORE_PROVIDER,
  signals_search: {
    endpoint: matchScore.SIGNALS_SEARCH_ENDPOINT,
    api_key: matchScore.SIGNALS_SEARCH_API_KEY,
    path: matchScore.SIGNALS_SEARCH_RELEVANCE_PATH,
  },
};

/** OPA sidecar for the forwarded-coordinator permission check (#1052). */
export const opaConfig = {
  url: keycloak.OPA_URL.replace(/\/$/, ''),
  timeout_ms: keycloak.OPA_TIMEOUT_MS,
};

/**
 * Discover BFF -> signals-search. Both fields are optional: when either is
 * unset the BFF uses the native item fetch, so absence must not crash boot.
 */
export const signalsSearchConfig = {
  url: signalsSearch.SIGNALS_SEARCH_URL,
  api_key: signalsSearch.SIGNALS_SEARCH_API_KEY,
  // Optional spatial radius in metres. When unset the discover BFF sends none
  // (signals-search's default applies) but reports DEFAULT_SEARCH_DISTANCE_METERS.
  distanceMeters: signalsSearch.SIGNALS_SEARCH_DISTANCE_METERS,
  // Blue Dots exchange network: copies of it are included in the native
  // fallback (utils/exchange_copies.ts). Unset: the fallback is local only.
  exchange_network_id: signalsSearch.EXCHANGE_NETWORK_ID,
};

/**
 * Serve the OpenAPI spec and Scalar reference UI at /api/reference. Disabled
 * when INSTANCE_ENV=production unless API_REFERENCE_FORCE is set; the
 * published reference is the bluedots-docs site.
 */
export const apiReferenceEnabled: boolean =
  api.API_REFERENCE_ENABLED &&
  (instance.INSTANCE_ENV !== 'production' || api.API_REFERENCE_FORCE);

export function getCurrentApiBaseUrl(): string {
  const parsedUrl = new URL(api.API_DOMAIN);

  if (instance.INSTANCE_ENV === 'development' && !parsedUrl.port) {
    parsedUrl.port = String(api.API_PORT);
  }

  return parsedUrl.toString().replace(/\/$/, '');
}

const postgresPort = databases.POSTGRES_PORT ?? databases.DATABASE_PORT;
const pg_url =
  databases.POSTGRES_URL ??
  `postgres://${databases.POSTGRES_USER}:${databases.POSTGRES_PASSWORD}@${databases.POSTGRES_HOST}:${postgresPort}/${databases.POSTGRES_DB}`;

const redis_url =
  databases.REDIS_URL ??
  `redis://:${databases.REDIS_PASSWORD}@${databases.REDIS_HOST}:${databases.REDIS_PORT}`;

export const databasesConfig = {
  pg_url,
  redis_url,
  redis_password: databases.REDIS_PASSWORD,
  redis_port: databases.REDIS_PORT,
  ingest_stream: databases.INGEST_STREAM,
  ingest_stream_maxlen: databases.INGEST_STREAM_MAXLEN,
};
