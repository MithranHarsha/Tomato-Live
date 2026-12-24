import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema } from '../../lib/errors.js';
import { requireRole } from '../auth/plugin.js';
import { ORDER_STATUSES } from '../orders/state-machine.js';
import { DELAY_REASONS } from './delays.js';
import { delayReport } from './report.js';

export const supportRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/delays',
    {
      onRequest: requireRole('admin'),
      schema: {
        tags: ['support'],
        summary: 'Late orders classified by cause (admin)',
        description:
          'Covers orders in progress and those delivered within the last `hours`. Each stage of an order is compared ' +
          'with how long it should take; the reason is the stage that overran most.',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          hours: z.coerce.number().positive().max(24).default(1),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
        response: {
          200: z.object({
            orders_checked: z.number(),
            delayed: z.number(),
            by_reason: z.array(
              z.object({ reason: z.enum(DELAY_REASONS), count: z.number(), average_late_minutes: z.number() }),
            ),
            orders: z.array(
              z.object({
                order_id: z.string(),
                status: z.enum(ORDER_STATUSES),
                reason: z.enum(DELAY_REASONS),
                late_minutes: z.number(),
                stages: z.array(
                  z.object({
                    stage: z.string(),
                    took_minutes: z.number(),
                    expected_minutes: z.number(),
                    in_progress: z.boolean(),
                  }),
                ),
              }),
            ),
          }),
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
      },
    },
    async (req) => delayReport(req.query.hours, req.query.limit),
  );
};
