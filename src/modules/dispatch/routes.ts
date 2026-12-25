import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema } from '../../lib/errors.js';
import { IdParams, Lat, Lng, Uuid } from '../../lib/schemas.js';
import { assertSelfOrAdmin, requireRole } from '../auth/plugin.js';
import { loadRiderPosition } from '../tracking/state.js';
import { acceptOffer, listOpenOffers, rejectOffer } from './offers.service.js';
import { loadJobs } from './jobs.js';
import { enqueueDispatch } from './queue.js';
import { planRoute } from './route.js';
import { measureDemand, policyFor } from './surge.js';

const OfferParams = z.object({ id: Uuid, offerId: Uuid });
const Position = z.object({ lat: z.number(), lng: z.number() });

const errors = { 400: ErrorResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema };

export const offerRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/:id/offers',
    {
      onRequest: requireRole('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Open offers for a rider',
        security: [{ bearerAuth: [] }],
        params: IdParams,
        response: {
          200: z.object({
            offers: z.array(
              z.object({
                offer_id: z.string(),
                order_id: z.string(),
                distance_m: z.number().describe('Distance to the restaurant when the offer was made'),
                batched: z.boolean().describe('On the way of an order you already have'),
                pickup: Position,
                dropoff: Position,
                expires_at: z.string(),
              }),
            ),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      assertSelfOrAdmin(req.user, req.params.id);
      const offers = await listOpenOffers(req.params.id);
      return {
        offers: offers.map((o) => ({
          ...o,
          distance_m: Math.round(o.distance_m),
          expires_at: o.expires_at.toISOString(),
        })),
      };
    },
  );

  app.get(
    '/:id/route',
    {
      onRequest: requireRole('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Stops for the orders a rider has accepted, in the best order',
        security: [{ bearerAuth: [] }],
        params: IdParams,
        response: {
          200: z.object({
            stops: z.array(
              z.object({
                order_id: z.string(),
                type: z.enum(['pickup', 'dropoff']),
                location: Position,
                eta_seconds: z.number().describe('Until the food is collected or handed over'),
              }),
            ),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const { id } = req.params;
      assertSelfOrAdmin(req.user, id);
      const jobs = (await loadJobs([id])).get(id)!;
      if (!jobs[0]) return { stops: [] };
      const start = (await loadRiderPosition(id)) ?? jobs[0].pickup ?? jobs[0].dropoff;
      return {
        stops: planRoute(start, jobs).map((s) => ({
          order_id: s.orderId,
          type: s.type,
          location: s.at,
          eta_seconds: Math.round(s.seconds),
        })),
      };
    },
  );

  app.post(
    '/:id/offers/:offerId/accept',
    {
      onRequest: requireRole('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Accept an offer',
        description:
          'Assigns the order to the rider. Returns 409 when the offer has expired, was already answered or ' +
          'withdrawn, or when the rider is at capacity.',
        security: [{ bearerAuth: [] }],
        params: OfferParams,
        response: {
          200: z.object({
            offer_id: z.string(),
            order_id: z.string(),
            rider_id: z.string(),
            status: z.literal('ACCEPTED'),
          }),
          ...errors,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req) => {
      const { id, offerId } = req.params;
      assertSelfOrAdmin(req.user, id);
      const orderId = await acceptOffer(id, offerId);
      return { offer_id: offerId, order_id: orderId, rider_id: id, status: 'ACCEPTED' as const };
    },
  );

  app.post(
    '/:id/offers/:offerId/reject',
    {
      onRequest: requireRole('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Turn down an offer so the order moves on immediately',
        security: [{ bearerAuth: [] }],
        params: OfferParams,
        response: {
          200: z.object({ offer_id: z.string(), order_id: z.string(), status: z.literal('REJECTED') }),
          ...errors,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req) => {
      const { id, offerId } = req.params;
      assertSelfOrAdmin(req.user, id);
      const orderId = await rejectOffer(id, offerId);
      await enqueueDispatch([orderId]).catch((err: unknown) =>
        req.log.error({ err, orderId }, 'could not queue dispatch'),
      );
      return { offer_id: offerId, order_id: orderId, status: 'REJECTED' as const };
    },
  );
};

export const dispatchRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/demand',
    {
      onRequest: requireRole('restaurant'),
      schema: {
        tags: ['dispatch'],
        summary: 'Orders waiting around a point compared with the room riders there have',
        description:
          'It is a surge when at least 3 orders are waiting and they outnumber the free places. Dispatch then searches ' +
          'further, accepts longer detours for batching and serves the longest-waiting orders first.',
        security: [{ bearerAuth: [] }],
        querystring: z.object({ lat: z.coerce.number().pipe(Lat), lng: z.coerce.number().pipe(Lng) }),
        response: {
          200: z.object({
            surge: z.boolean(),
            waiting_orders: z.number(),
            free_slots: z.number(),
            search_radius_m: z.number(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const demand = await measureDemand(req.query);
      return {
        surge: demand.surge,
        waiting_orders: demand.waitingOrders,
        free_slots: demand.freeSlots,
        search_radius_m: policyFor(demand).radiusM,
      };
    },
  );
};
