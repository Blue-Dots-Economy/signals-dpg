import z from 'zod';

/** Query for GET /api/v1/geo/place. `ref` is the provider's place id (Mappls eLoc). */
export const GeoPlaceQuerySchema = z.object({
  ref: z.string().trim().regex(/^[A-Za-z0-9]{6,10}$/, 'ref must be a place id'),
});
export type GeoPlaceQuery = z.infer<typeof GeoPlaceQuerySchema>;

/** 200 response for GET /api/v1/geo/place. */
export const GeoPlaceResponseSchema = z.object({ lat: z.number(), lng: z.number() });
export type GeoPlaceResponse = z.infer<typeof GeoPlaceResponseSchema>;
