import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema } from '../../lib/errors.js';
import { Subscriber } from '../../lib/pubsub.js';
import { IdParams } from '../../lib/schemas.js';
import { authenticateStream } from '../auth/plugin.js';
import { getOrderFor } from '../orders/service.js';
import { isTerminal } from '../orders/state-machine.js';
import { openTrackingStream } from './stream.js';

export const trackingRoutes: FastifyPluginAsyncZod = async (app) => {
  const subscriber = new Subscriber();
  const open = new Set<() => void>();

  // Streams never finish by themselves, so they would otherwise hold up shutdown.
  app.addHook('preClose', async () => {
    for (const end of open) end();
  });
  app.addHook('onClose', () => subscriber.close());

  app.get(
    '/:id/track',
    {
      onRequest: authenticateStream,
      // A HEAD request would open a stream that nobody reads.
      exposeHeadRoute: false,
      schema: {
        tags: ['tracking'],
        summary: 'Follow an order live (server-sent events)',
        description:
          'Streams the status, the rider position and an ETA until the order is delivered or cancelled, then closes. ' +
          'Events: `snapshot` (on connect and every 15 seconds), `status` (status, payment or rider changed) and ' +
          '`location` (the rider moved). Every event carries the full state: `{type, order_id, status, payment_status, ' +
          'rider: {id, online, location: {lat, lng}, last_seen_at} | null, eta_seconds, eta_at}`. ' +
          'Visible to the customer, the restaurant, the assigned rider and admins.',
        security: [{ bearerAuth: [] }],
        params: IdParams,
        querystring: z.object({
          token: z.string().optional().describe('JWT, for clients such as EventSource that cannot set headers'),
        }),
        response: {
          200: { description: 'Event stream', content: { 'text/event-stream': { schema: z.string() } } },
          204: z.null().describe('Reconnect after the final status: there is nothing more to follow'),
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const order = await getOrderFor(req.user, req.params.id);
      // EventSource reconnects whenever a stream ends, and only a 204 makes it stop.
      if (isTerminal(order.status) && req.headers['last-event-id'] === order.status) {
        return reply.status(204).send(null);
      }

      const { stream, end } = await openTrackingStream(subscriber, order.id, {
        onError: (err) => req.log.error({ err, orderId: order.id }, 'tracking refresh failed'),
      });
      open.add(end);
      stream.once('close', () => open.delete(end));
      return reply
        .headers({
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          // Stops nginx-style proxies from holding events back.
          'x-accel-buffering': 'no',
        })
        .send(stream as never);
    },
  );
};
