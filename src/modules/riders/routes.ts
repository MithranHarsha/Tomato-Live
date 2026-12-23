import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema, forbidden } from '../../lib/errors.js';
import { IdParams, Lng } from '../../lib/schemas.js';
import { requireRole } from '../auth/plugin.js';
import { MAX_GEO_LAT, recordLocation } from './location-store.js';

const GeoLat = z.number().min(-MAX_GEO_LAT).max(MAX_GEO_LAT);

export const riderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/:id/location',
    {
      onRequest: requireRole('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Report the current rider position',
        description: 'Send every 5 seconds. The first ping brings a rider online; 60 seconds of silence takes them offline.',
        security: [{ bearerAuth: [] }],
        params: IdParams,
        body: z.object({ lat: GeoLat, lng: Lng }),
        response: {
          200: z.object({ rider_id: z.string(), online: z.literal(true), recorded_at: z.string() }),
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
      },
    },
    async (req) => {
      // Not even admins can report a position on a rider's behalf.
      if (req.user.sub !== req.params.id) throw forbidden('You can only report your own location');
      const now = Date.now();
      await recordLocation(req.params.id, req.body, now);
      return { rider_id: req.params.id, online: true as const, recorded_at: new Date(now).toISOString() };
    },
  );
};
