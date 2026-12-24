import type { FastifyCorsOptions } from '@fastify/cors';
import { EXPORT_EXPOSED_HEADERS } from '@/services/action_export/headers';

/**
 * The API's CORS settings. The UI calls the API cross-origin, so a response
 * header it must read has to be exposed: the export filename and counts, and
 * `ETag`, which an item write sends back as `If-Match`.
 */
export function apiCorsOptions(allowedOrigins: readonly string[]): FastifyCorsOptions {
  return {
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes(origin)) {
        return cb(null, true);
      } else {
        return cb(new Error('Not allowed'), false);
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    exposedHeaders: [...EXPORT_EXPOSED_HEADERS, 'ETag'],
  };
}
