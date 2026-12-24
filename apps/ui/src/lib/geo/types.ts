export interface LatLng {
  lat: number;
  lng: number;
}

export interface GeoComponents {
  locality?: string;  // area / sublocality / neighbourhood
  city?: string;
  state?: string;
  postcode?: string;
  country?: string;
}

export interface GeoSuggestion {
  /** Human-readable label shown in the dropdown. */
  label: string;
  /** Missing when the provider's suggestions carry no coordinates; read the point with `pickPoint`. */
  lat?: number;
  lng?: number;
  /** Provider place id, used by `resolve`. */
  ref?: string;
  components?: GeoComponents;
}

export interface GeoProvider {
  /** Returns ranked suggestions for a free-text query (empty array on error). */
  suggest(query: string, signal?: AbortSignal): Promise<GeoSuggestion[]>;
  /**
   * Coordinates for a suggestion that has none (null when not found or on error).
   * Only providers whose suggestions lack coordinates implement it.
   */
  resolve?(suggestion: GeoSuggestion, signal?: AbortSignal): Promise<LatLng | null>;
}
