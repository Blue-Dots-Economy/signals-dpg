import z from 'zod';

/** Query for GET /api/v1/geo/suggest. */
export const GeoSuggestQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
});
export type GeoSuggestQuery = z.infer<typeof GeoSuggestQuerySchema>;

/** 200 response for GET /api/v1/geo/suggest. `ref` is the provider's place id. */
export const GeoSuggestResponseSchema = z.object({
  suggestions: z.array(z.object({ label: z.string(), ref: z.string() })),
});
export type GeoSuggestResponse = z.infer<typeof GeoSuggestResponseSchema>;

/** Query for GET /api/v1/geo/place. */
export const GeoPlaceQuerySchema = z.object({
  ref: z.string().trim().regex(/^[A-Za-z0-9]{6,10}$/, 'ref must be a place id'),
});
export type GeoPlaceQuery = z.infer<typeof GeoPlaceQuerySchema>;

/** 200 response for GET /api/v1/geo/place. */
export const GeoPlaceResponseSchema = z.object({ lat: z.number(), lng: z.number() });
export type GeoPlaceResponse = z.infer<typeof GeoPlaceResponseSchema>;
