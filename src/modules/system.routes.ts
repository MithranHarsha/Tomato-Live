import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { pool } from '../lib/db.js';
import { redis } from '../lib/redis.js';

const HealthSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  checks: z.object({ postgres: z.boolean(), redis: z.boolean() }),
  uptime_s: z.number(),
});

export const systemRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/health',
    {
      schema: {
        tags: ['system'],
        summary: 'Liveness and dependency checks',
        response: { 200: HealthSchema, 503: HealthSchema },
      },
    },
    async (_req, reply) => {
      const [postgres, redisOk] = await Promise.all([
        pool.query('SELECT 1').then(() => true, () => false),
        redis.ping().then((r) => r === 'PONG', () => false),
      ]);
      const ok = postgres && redisOk;
      return reply.status(ok ? 200 : 503).send({
        status: ok ? 'ok' : 'degraded',
        checks: { postgres, redis: redisOk },
        uptime_s: Math.round(process.uptime()),
      });
    },
  );
};
