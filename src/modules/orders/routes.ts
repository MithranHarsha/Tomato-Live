import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ErrorResponseSchema, forbidden } from '../../lib/errors.js';
import { IdParams } from '../../lib/schemas.js';
import { authenticate, requireRole } from '../auth/plugin.js';
import { enqueueDispatch } from '../dispatch/queue.js';
import { presentOrder } from './repository.js';
import { ChangeStatusBody, CreateOrderBody, IdempotencyHeaders, OrderSchema } from './schemas.js';
import { changeStatus, createOrder, getOrderFor } from './service.js';

export const orderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '',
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
  app.get(
    '/:id',
    {
      onRequest: authenticate,
      schema: {
        tags: ['orders'],
        summary: 'Get an order',
        description: 'Visible to the customer, the restaurant, the assigned rider and admins.',
        security: [{ bearerAuth: [] }],
        params: IdParams,
        response: {
          200: OrderSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req) => presentOrder(await getOrderFor(req.user, req.params.id)),
  );

  app.post(
    '/:id/status',
    {
      onRequest: authenticate,
      schema: {
        tags: ['orders'],
        summary: 'Move an order to its next status',
        description:
          'PLACED -> ACCEPTED -> READY by the restaurant, READY -> PICKED_UP -> DELIVERED by the assigned rider. ' +
          'Customers can cancel while PLACED; restaurants can cancel until pickup. Illegal moves return 409.',
        security: [{ bearerAuth: [] }],
        params: IdParams,
        body: ChangeStatusBody,
        response: {
          200: OrderSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req) => {
      const order = await changeStatus(req.user, req.params.id, req.body.status, req.body.reason);
      if (order.status === 'READY') {
        // The change is already committed, so a queue failure must not fail the request:
        // the dispatch reconciler picks the order up instead.
        await enqueueDispatch([order.id]).catch((err: unknown) =>
          req.log.error({ err, orderId: order.id }, 'could not queue dispatch'),
        );
      }
      return presentOrder(order);
    },
  );
};
