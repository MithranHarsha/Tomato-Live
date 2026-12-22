import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ErrorResponseSchema, forbidden } from '../../lib/errors.js';
import { requireRole } from '../auth/plugin.js';
import { presentOrder } from './repository.js';
import { CreateOrderBody, IdempotencyHeaders, OrderSchema } from './schemas.js';
import { createOrder } from './service.js';

export const orderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/',
    {
      onRequest: requireRole('customer'),
      schema: {
        tags: ['orders'],
        summary: 'Place an order',
        description:
          'Creates at most one order per Idempotency-Key. Repeating a request returns the original order with ' +
          '`Idempotency-Replayed: true`; reusing a key for a different order is rejected with 422.',
        security: [{ bearerAuth: [] }],
        headers: IdempotencyHeaders,
        body: CreateOrderBody,
        response: {
          201: OrderSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          422: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      // Admins pass role guards but have no customer profile to order with.
      if (req.user.role !== 'customer') throw forbidden('Only customers can place orders');
      const { order, replayed } = await createOrder(req.user.sub, req.headers['idempotency-key'], req.body);
      if (replayed) reply.header('idempotency-replayed', 'true');
      return reply.status(201).send(await presentOrder(order));
    },
  );
};
