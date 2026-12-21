import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema, notFound } from '../../lib/errors.js';
import { Lat, Lng } from '../../lib/schemas.js';
import { authenticate } from './plugin.js';
import { getActor, login, registerActor } from './service.js';
import { ROLES } from './types.js';

const Email = z.email().max(254);
const Password = z.string().min(8).max(128);
const Name = z.string().trim().min(1).max(120);

const RegisterBody = z.discriminatedUnion('role', [
  z.object({ role: z.literal('customer'), name: Name, email: Email, password: Password, lat: Lat.optional(), lng: Lng.optional() }),
  z.object({ role: z.literal('restaurant'), name: Name, email: Email, password: Password, lat: Lat, lng: Lng }),
  z.object({
    role: z.literal('rider'),
    name: Name,
    email: Email,
    password: Password,
    capacity: z.number().int().min(1).max(10).default(2),
  }),
]);

const UserSchema = z.object({
  id: z.string(),
  role: z.enum(ROLES),
  name: z.string(),
  email: z.string().nullable(),
});
const TokenResponse = z.object({ token: z.string(), user: UserSchema });

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/register',
    {
      schema: {
        tags: ['auth'],
        summary: 'Create a customer, restaurant or rider account',
        body: RegisterBody,
        response: { 201: TokenResponse, 400: ErrorResponseSchema, 409: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const user = await registerActor(req.body);
      const token = app.signToken({ sub: user.id, role: user.role });
      return reply.status(201).send({ token, user });
    },
  );

  app.post(
    '/login',
    {
      schema: {
        tags: ['auth'],
        summary: 'Exchange email and password for a JWT',
        body: z.object({ email: Email, password: z.string().min(1).max(128) }),
        response: { 200: TokenResponse, 400: ErrorResponseSchema, 401: ErrorResponseSchema },
      },
    },
    async (req) => {
      const user = await login(req.body.email, req.body.password);
      return { token: app.signToken({ sub: user.id, role: user.role }), user };
    },
  );

  app.get(
    '/me',
    {
      preHandler: authenticate,
      schema: {
        tags: ['auth'],
        summary: 'Current user',
        security: [{ bearerAuth: [] }],
        response: { 200: UserSchema, 401: ErrorResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req) => {
      const user = await getActor(req.user.sub);
      if (!user) throw notFound('User no longer exists', 'USER_NOT_FOUND');
      return user;
    },
  );
};
