import Fastify, { LogController, type FastifyInstance, type FastifyRequest } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { randomUUID } from 'node:crypto';
import { env } from './config/env.js';
import { registerDocs } from './lib/docs.js';
import { registerErrorHandling } from './lib/errors.js';
import { registerAuth } from './modules/auth/plugin.js';
import { authRoutes } from './modules/auth/routes.js';
import { dispatchRoutes, offerRoutes } from './modules/dispatch/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { systemRoutes } from './modules/system.routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';

const SLOW_REQUEST_MS = 1_000;

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      env.NODE_ENV === 'test'
        ? false
        : {
            level: env.LOG_LEVEL,
            serializers: {
              // Tracking URLs may carry a token, which must not end up in the logs.
              req: (req: FastifyRequest) => ({
                method: req.method,
                url: req.url.replace(/([?&]token=)[^&]*/g, '$1[redacted]'),
                remoteAddress: req.ip,
              }),
            },
            ...(env.NODE_ENV === 'development'
              ? { transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss' } } }
              : {}),
          },
    genReqId: (req) => (req.headers['x-request-id'] as string | undefined) ?? randomUUID(),
    trustProxy: true,
    logController: new LogController({ disableRequestLogging: true }),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.addHook('onRequest', (req, reply, done) => {
    reply.header('x-request-id', req.id);
    done();
  });
  // Two lines for every ping would drown out everything else, so only notable requests are logged.
  app.addHook('onResponse', (req, reply, done) => {
    if (reply.statusCode >= 400 || reply.elapsedTime > SLOW_REQUEST_MS) {
      req.log.info({ req, statusCode: reply.statusCode, ms: Math.round(reply.elapsedTime) }, 'request');
    }
    done();
  });

  registerErrorHandling(app);
  await registerDocs(app);

  await app.register(registerAuth);

  await app.register(systemRoutes);
  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(orderRoutes, { prefix: '/api/orders' });
  await app.register(trackingRoutes, { prefix: '/api/orders' });
  await app.register(riderRoutes, { prefix: '/api/riders' });
  await app.register(offerRoutes, { prefix: '/api/riders' });
  await app.register(dispatchRoutes, { prefix: '/api/dispatch' });
  await app.register(paymentRoutes, { prefix: '/api/payments' });
  await app.register(supportRoutes, { prefix: '/api/support' });
  await app.register(evalRoutes, { prefix: '/api/eval' });

  return app;
}
