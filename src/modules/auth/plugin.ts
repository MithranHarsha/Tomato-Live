import jwt from '@fastify/jwt';
import type { FastifyInstance, FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import fp from 'fastify-plugin';
import { env } from '../../config/env.js';
import { forbidden, unauthorized } from '../../lib/errors.js';
import { enforceLocalLimit } from '../../lib/rate-limit.js';
import { findVerified, rememberVerified } from './token-cache.js';
import type { AuthUser, Role } from './types.js';

declare module 'fastify' {
  interface FastifyInstance {
    signToken(user: AuthUser): string;
  }
}

async function authPlugin(app: FastifyInstance): Promise<void> {
  await app.register(jwt, {
    secret: env.JWT_SECRET,
    sign: { expiresIn: env.JWT_EXPIRES_IN },
  });
  app.decorate('signToken', (user: AuthUser) => app.jwt.sign({ sub: user.sub, role: user.role }));
}

export const registerAuth = fp(authPlugin, { name: 'auth' });

// The guards below are onRequest hooks: callers are authenticated before their input is validated.

/** Identifies the caller and counts the request against their limit. */
async function verify(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { authorization } = req.headers;
  if (!authorization) throw unauthorized('Missing bearer token');
  const known = findVerified(authorization);
  if (known) {
    req.user = known;
  } else {
    try {
      const claims = await req.jwtVerify<AuthUser & { exp: number }>();
      rememberVerified(authorization, claims, claims.exp);
    } catch {
      throw unauthorized('Invalid or expired token', 'INVALID_TOKEN');
    }
  }
  enforceLocalLimit(reply, req.user.sub, env.RATE_LIMIT_PER_MINUTE);
}

export const authenticate: onRequestAsyncHookHandler = async (req, reply) => {
  await verify(req, reply);
};

/**
 * Also accepts the token as ?token=, since browsers' EventSource cannot set headers.
 * Only for streams: tokens in URLs leak easily, so other endpoints refuse them.
 */
export const authenticateStream: onRequestAsyncHookHandler = async (req, reply) => {
  const { token } = req.query as { token?: unknown };
  if (!req.headers.authorization && typeof token === 'string') req.headers.authorization = `Bearer ${token}`;
  await verify(req, reply);
};

/** Requires a valid token whose role is one of `roles`. Admin is always allowed. */
export function requireRole(...roles: Role[]): onRequestAsyncHookHandler {
  return async (req, reply) => {
    await verify(req, reply);
    if (req.user.role !== 'admin' && !roles.includes(req.user.role)) {
      throw forbidden(`This action requires role: ${roles.join(' or ')}`);
    }
  };
}

/** Requires that the caller is the given principal (e.g. a rider acting on their own id) or an admin. */
export function assertSelfOrAdmin(user: AuthUser, id: string): void {
  if (user.role !== 'admin' && user.sub !== id) {
    throw forbidden('You can only act on your own account');
  }
}
