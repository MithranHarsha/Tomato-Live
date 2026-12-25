import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance } from 'fastify';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';

export async function registerDocs(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato Live API',
        description:
          'Orders, rider dispatch, rider location ingestion, live tracking, payments and support. ' +
          'Authenticate with `Authorization: Bearer <jwt>`. All errors share the `Error` schema.',
        version: '0.1.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
      tags: [
        { name: 'system', description: 'Health and readiness' },
        { name: 'auth', description: 'Accounts and tokens' },
        { name: 'orders', description: 'Order lifecycle' },
        { name: 'riders', description: 'Rider locations and offers' },
        { name: 'dispatch', description: 'Demand and surge' },
        { name: 'tracking', description: 'Realtime order tracking' },
        { name: 'payments', description: 'Payment provider webhooks' },
        { name: 'support', description: 'AI support assistant' },
        { name: 'eval', description: 'Test hooks (enabled by EVAL_HOOKS_ENABLED)' },
      ],
    },
    transform: jsonSchemaTransform,
    transformObject: jsonSchemaTransformObject,
  });

  await app.register(swaggerUi, { routePrefix: '/docs' });
}
