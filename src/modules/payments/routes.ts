import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { badRequest, ErrorResponseSchema, unauthorized } from '../../lib/errors.js';
import { Uuid } from '../../lib/schemas.js';
import { applyPayment } from './service.js';
import { verifySignature } from './signature.js';

const EventEnvelope = z.object({ id: z.string().min(1).max(255), type: z.string().min(1).max(100) });
const PaymentSucceeded = EventEnvelope.extend({
  type: z.literal('payment.succeeded'),
  data: z.object({ order_id: Uuid, amount: z.number().positive() }),
});

const WebhookResponse = z.object({
  received: z.literal(true),
  outcome: z.enum(['paid', 'duplicate', 'already_paid', 'paid_after_cancellation', 'ignored']),
});

function parseEvent<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw badRequest(
    'Request validation failed',
    'VALIDATION_ERROR',
    parsed.error.issues.map((i) => ({ path: ['body', ...i.path].join('.'), message: i.message })),
  );
}

export const paymentRoutes: FastifyPluginAsyncZod = async (app) => {
  // Signatures cover the exact bytes sent, so this plugin keeps bodies unparsed.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.post(
    '/webhook',
    {
      // The schemas below only document the route: nothing is validated before the signature is.
      validatorCompiler: () => (value) => ({ value }),
      schema: {
        tags: ['payments'],
        summary: 'Payment provider webhook',
        description:
          'Requires `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, at most five ' +
          'minutes old. Redelivered events return 200 with outcome `duplicate` and change nothing.',
        headers: z.object({ 'x-signature': z.string() }),
        body: PaymentSucceeded,
        response: {
          200: WebhookResponse,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          422: ErrorResponseSchema,
        },
      },
    },
    async (req) => {
      const raw = Buffer.isBuffer(req.body) ? (req.body as Buffer) : Buffer.alloc(0);
      const header = req.headers['x-signature'] as string | undefined;
      const check = verifySignature(env.PAYMENT_WEBHOOK_SECRET, header, raw);
      if (check !== 'valid') {
        req.log.warn({ check }, 'payment webhook rejected');
        throw check === 'expired'
          ? unauthorized('Webhook signature has expired', 'SIGNATURE_EXPIRED')
          : unauthorized('Webhook signature is missing or invalid', 'INVALID_SIGNATURE');
      }

      let json: unknown;
      try {
        json = JSON.parse(raw.toString('utf8'));
      } catch {
        throw badRequest('Body is not valid JSON');
      }

      // Acknowledge event types we do not use, otherwise the provider keeps retrying them.
      if (parseEvent(EventEnvelope, json).type !== 'payment.succeeded') {
        return { received: true as const, outcome: 'ignored' as const };
      }
      const event = parseEvent(PaymentSucceeded, json);
      const outcome = await applyPayment({ id: event.id, orderId: event.data.order_id, amount: event.data.amount });
      if (outcome === 'already_paid' || outcome === 'paid_after_cancellation') {
        req.log.warn({ eventId: event.id, orderId: event.data.order_id, outcome }, 'payment needs a refund');
      }
      return { received: true as const, outcome };
    },
  );
};
