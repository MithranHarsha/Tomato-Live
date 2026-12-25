import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { ErrorResponseSchema } from '../../lib/errors.js';
import { enforceLimit } from '../../lib/rate-limit.js';
import { Uuid } from '../../lib/schemas.js';
import { authenticate, requireRole } from '../auth/plugin.js';
import { getOrderFor } from '../orders/service.js';
import { ORDER_STATUSES } from '../orders/state-machine.js';
import { answerQuestion } from './assistant.js';
import { DELAY_REASONS } from './delays.js';
import { delayReport } from './report.js';

const UUID_IN_TEXT = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

export const supportRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/ask',
    {
      onRequest: authenticate,
      schema: {
        tags: ['support'],
        summary: 'Ask about an order in plain language',
        description:
          'Answers questions such as "where is my order?" and "why is it late?" from live order data. Without an ' +
          '`order_id` it looks at your most recent orders. `order` carries the real status alongside the text, and ' +
          '`tools_used` lists the lookups behind the answer.',
        security: [{ bearerAuth: [] }],
        body: z.object({
          question: z.string().trim().min(1).max(500),
          order_id: Uuid.optional().describe('Also recognised when written in the question'),
        }),
        response: {
          200: z.object({
            answer: z.string(),
            order: z
              .object({ id: z.string(), status: z.enum(ORDER_STATUSES), eta_minutes: z.number().nullable() })
              .nullable(),
            tools_used: z.array(z.object({ name: z.string(), order_id: z.string().optional() })),
            answered_by: z.enum(['model', 'template']),
          }),
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      await enforceLimit(reply, 'support', req.user.sub, env.SUPPORT_LIMIT_PER_MINUTE);
      const { question } = req.body;
      const orderId = req.body.order_id ?? UUID_IN_TEXT.exec(question)?.[0];
      // Asking about someone else's order is refused before anything else happens.
      if (orderId) await getOrderFor(req.user, orderId);
      return answerQuestion(req.user, question, orderId?.toLowerCase(), req.log);
    },
  );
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
