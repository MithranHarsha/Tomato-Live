import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { ErrorResponseSchema, notFound } from '../../lib/errors.js';
import { Lat, Lng } from '../../lib/schemas.js';
import { createActors } from './service.js';

const Count = z.number().int().min(0).max(1000).default(0);

const ActorsBody = z.object({
  riders: Count,
  restaurants: Count,
  customers: Count,
  near: z.object({ lat: Lat, lng: Lng }).default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

const Actor = z.object({ id: z.string(), token: z.string() });

const ActorsResponse = z.object({
  riders: z.array(Actor.extend({ capacity: z.number().int() })),
  restaurants: z.array(Actor),
  customers: z.array(Actor),
});

/**
 * Test hooks used by automated evaluation. Only registered when EVAL_HOOKS_ENABLED=true;
 * otherwise every /api/eval route answers 404.
 */
export const evalRoutes: FastifyPluginAsyncZod = async (app) => {
  if (!env.EVAL_HOOKS_ENABLED) {
    app.addHook('onRequest', async () => {
      throw notFound('Eval hooks are disabled', 'EVAL_DISABLED');
    });
  }

  app.post(
    '/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Create riders, restaurants and customers near a point, with tokens',
        body: ActorsBody,
        response: { 200: ActorsResponse, 400: ErrorResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req) => {
      const created = await createActors(req.body);
      const token = (sub: string, role: 'rider' | 'restaurant' | 'customer') => app.signToken({ sub, role });

      return {
        riders: created.riders.map((r) => ({ id: r.id, token: token(r.id, 'rider'), capacity: r.capacity })),
        restaurants: created.restaurants.map((r) => ({ id: r.id, token: token(r.id, 'restaurant') })),
        customers: created.customers.map((c) => ({ id: c.id, token: token(c.id, 'customer') })),
      };
    },
  );
};
