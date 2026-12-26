import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findVerified, rememberVerified } from '../src/modules/auth/token-cache.js';
import { bearer, createActors, createTestApp } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await createTestApp();
});
afterAll(async () => {
  await app.close();
});

describe('verified token cache', () => {
  it('forgets a token once it expires', () => {
    const user = { sub: 'someone', role: 'rider' as const };
    rememberVerified('Bearer t', user, 1_000);
    expect(findVerified('Bearer t', 999_999)).toEqual(user);
    expect(findVerified('Bearer t', 1_000_000)).toBeNull();
    expect(findVerified('Bearer t', 1)).toBeNull();
  });

  it('still refuses altered copies of a token that was just accepted', async () => {
    const [rider, other] = (await createActors(app, { riders: 2 })).riders;
    const get = (id: string, token: string) =>
      app.inject({ method: 'GET', url: `/api/riders/${id}/offers`, headers: bearer(token) });
    for (let i = 0; i < 2; i++) expect((await get(rider!.id, rider!.token)).statusCode).toBe(200);

    const [head, , signature] = rider!.token.split('.');
    const claims = Buffer.from(JSON.stringify({ sub: rider!.id, role: 'admin', exp: 9_999_999_999 })).toString('base64url');
    expect((await get(rider!.id, `${head}.${claims}.${signature}`)).statusCode).toBe(401);
    expect((await get(rider!.id, `${rider!.token.slice(0, -4)}AAAA`)).statusCode).toBe(401);
    expect((await get(other!.id, rider!.token)).statusCode).toBe(403);
  });
});
