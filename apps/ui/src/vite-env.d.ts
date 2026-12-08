/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_MAP_PROVIDER: string;
  readonly VITE_GOOGLE_MAPS_API_KEY: string;
  readonly VITE_PHOTON_URL?: string;
  readonly VITE_MAP_PROVIDER_API_KEY?: string;
  readonly VITE_MAP_TILES_URL?: string;
  readonly VITE_MAP_SEARCH_URL?: string;
  /** ISO 3166-1 alpha-2 country the address search is restricted to (#785), e.g. `IN`. */
  readonly VITE_GEO_COUNTRY?: string;
  readonly VITE_MAPBOX_ACCESS_TOKEN: string;
  readonly VITE_API_URL: string;
  readonly VITE_API_URLS: string;
  readonly VITE_DEFAULT_API_URL: string;
  readonly VITE_SHOW_INSTANCE_SELECTOR: string;
  /** Gates the free-text / no-profile match score (the `/discover` relevance
   * badge shown to signed-out viewers). Default ON; set 'false'/'0'/'off'/'no'
   * to hide it. Profile-to-profile match score is never affected. See
   * `lib/match-score-config.ts`. */
  readonly VITE_FREETEXT_MATCH_SCORE_ENABLED?: string;
  readonly VITE_NETWORK_ID: string;
  /** Per-deployment college/institute region code ("ka" | "up") selecting which
   * state's list backs the reference-autocomplete college field. Maps to
   * public/reference/colleges-<code>.json. Falls back to "ka". */
  readonly VITE_COLLEGE_DATASET?: string;
  /** Partner portal the SSO error page links back to ("Back to NCS"). */
  readonly VITE_SSO_PARTNER_URL?: string;
  /** Partner name shown on that link, e.g. "NCS". */
  readonly VITE_SSO_PARTNER_NAME?: string;
  /** Per-deployment base URL the reference datasets are fetched from (set via
   * ConfigMap). Falls back to the UI's own "/reference/". Lets the college
   * lists be hosted/updated independently of the UI image, like network.json. */
  readonly VITE_REFERENCE_BASE_URL?: string;
  readonly VITE_SERVED_BINDINGS?: string;
  readonly VITE_DEFAULT_NETWORK_THEME?: string;
  readonly VITE_DEFAULT_BRAND?: string;
  readonly VITE_BRAND_NAME?: string;
  readonly VITE_DEFAULT_VIEW_MODE?: 'list' | 'map';
  /** Per-deployment default map centre as "lat,lng" (falls back to Muzaffarnagar). */
  readonly VITE_MAP_DEFAULT_CENTER?: string;
  /** Per-deployment default map zoom (falls back to 12). */
  readonly VITE_MAP_DEFAULT_ZOOM?: string;
  /** Most map markers fetched per domain for one view, at every zoom. Falls back to 10000. */
  readonly VITE_MAP_MARKER_CAP?: string;
  /** Duration (ms) of the smooth cluster-click zoom animation. Falls back to 2000; 0 = instant. */
  readonly VITE_MAP_CLUSTER_ZOOM_ANIM_MS?: string;
  /** zIndex of the Google map's marker popup; must exceed every pin and cluster. Falls back to 1000000. */
  readonly VITE_MAP_POPUP_Z_INDEX?: string;
  /** Screen pixels within which map points merge into one bubble. Falls back to 80. */
  readonly VITE_MAP_CLUSTER_RADIUS_PX?: string;
  readonly VITE_ACTION_POLL_INTERVAL_MS?: string;
  // Max profiles fetched per network request; set per deployment via the
  // chart's ui.runtimeConfig. Read through getRuntimeEnv (network-api.ts).
  readonly VITE_PROFILE_FETCH_LIMIT?: string;
  readonly VITE_ENABLED_LANGUAGES: string;
  /** Phone country list, ISO:dial code pairs, e.g. "IN:+91,GB:+44"; first is the default. Unset = India. */
  readonly VITE_PHONE_COUNTRIES?: string;
  /** Browser tab title override for the tourist app. Falls back to the resolved brand title, else "Signals". */
  readonly VITE_TOURIST_APP_TITLE?: string;
  /** Dev/preview server port. Falls back to 5173. */
  readonly VITE_UI_PORT?: string;
  /**
   * Which login experience to serve: 'betterauth' (default, the OTP screens)
   * or 'keycloak' (OIDC Authorization Code + PKCE). See lib/keycloak-config.ts.
   */
  readonly VITE_AUTH_PROVIDER?: 'betterauth' | 'keycloak';
  /** Browser-facing Keycloak base URL, e.g. http://localhost:8080. */
  readonly VITE_KEYCLOAK_URL?: string;
  /** Shared realm. Falls back to 'bluedots'. */
  readonly VITE_KEYCLOAK_REALM?: string;
  /** Public OIDC client id. Falls back to 'signals-ui'. */
  readonly VITE_KEYCLOAK_CLIENT_ID?: string;
  /** Requested scopes. Falls back to 'openid profile email'. */
  readonly VITE_KEYCLOAK_SCOPE?: string;
}

declare const __DEFAULT_NETWORK_THEME__: string;
declare const __DEFAULT_BRAND__: string;
declare const __BRAND_REGISTRY__: Record<string, {
  faviconType?: 'png' | 'svg';
  logoShape?: 'square' | 'wordmark' | 'lockup';
  copy?: Record<string, string>;
  footerLogo?: string;
  footerLogoLight?: string;
  brands?: Record<string, { faviconType?: 'png' | 'svg'; logoShape?: 'square' | 'wordmark' | 'lockup'; copy?: Record<string, string>; footerLogo?: string; footerLogoLight?: string }>;
}>;

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
