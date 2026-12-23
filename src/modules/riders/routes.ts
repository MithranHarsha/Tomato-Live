import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema, forbidden, notFound } from '../../lib/errors.js';
import { IdParams, Lng } from '../../lib/schemas.js';
import { assertSelfOrAdmin, requireRole } from '../auth/plugin.js';
import { findNearestRiders, MAX_GEO_LAT, recordLocation } from './location-store.js';
import { getRiderStatus } from './presence.js';

const GeoLat = z.number().min(-MAX_GEO_LAT).max(MAX_GEO_LAT);

const Position = z.object({ lat: z.number(), lng: z.number() });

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
  app.get(
    '/nearby',
    {
      onRequest: requireRole('admin'),
      schema: {
        tags: ['riders'],
        summary: 'Online riders around a point, nearest first (admin)',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          lat: z.coerce.number().pipe(GeoLat),
          lng: z.coerce.number().pipe(Lng),
          radius_m: z.coerce.number().positive().max(50_000).default(5_000),
          limit: z.coerce.number().int().min(1).max(100).default(20),
        }),
        response: {
          200: z.object({
            riders: z.array(
              z.object({ id: z.string(), distance_m: z.number(), location: Position, last_seen_at: z.string() }),
            ),
          }),
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
      },
    },
    async (req) => {
      const { lat, lng, radius_m, limit } = req.query;
      const riders = await findNearestRiders({ lat, lng }, radius_m, limit);
      return {
        riders: riders.map((r) => ({
          id: r.riderId,
          distance_m: Math.round(r.distanceM),
          location: { lat: r.lat, lng: r.lng },
          last_seen_at: r.seenAt.toISOString(),
        })),
      };
    },
  );

  app.get(
    '/:id',
    {
      onRequest: requireRole('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Rider presence, load and last known position',
        description: 'Available to the rider and admins. An offline rider reports the last position before they went silent.',
        security: [{ bearerAuth: [] }],
        params: IdParams,
        response: {
          200: z.object({
            id: z.string(),
            online: z.boolean(),
            capacity: z.number(),
            active_orders: z.number(),
            location: Position.nullable(),
            last_seen_at: z.string().nullable(),
          }),
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req) => {
      assertSelfOrAdmin(req.user, req.params.id);
      const rider = await getRiderStatus(req.params.id);
      if (!rider) throw notFound('Rider not found', 'RIDER_NOT_FOUND');
      return rider;
    },
  );
};
