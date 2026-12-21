import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, createTestApp } from './helpers.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await createTestApp();
});
afterAll(async () => {
  await app.close();
});

describe('auth', () => {
  const rider = { role: 'rider', name: 'Asha', email: 'asha@example.com', password: 'correct-horse' };

  it('registers and returns a usable token', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: rider });
    expect(res.statusCode).toBe(201);
    const { token, user } = res.json();
    expect(user).toMatchObject({ role: 'rider', email: 'asha@example.com' });

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(token) });
    expect(me.statusCode).toBe(200);
    expect(me.json().id).toBe(user.id);
  });

  it('rejects duplicate emails with a conflict', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: rider });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('EMAIL_TAKEN');
  });

  it('logs in with the right password only', async () => {
    const ok = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: rider.email, password: rider.password },
    });
    expect(ok.statusCode).toBe(200);

    const bad = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: rider.email, password: 'wrong-password' },
    });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe('INVALID_CREDENTIALS');
  });

  it('returns field-level validation errors in the shared error format', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { role: 'restaurant', name: 'X', email: 'not-an-email', password: 'short' },
    });
    expect(res.statusCode).toBe(400);
    const { error } = res.json();
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.request_id).toBeTruthy();
    const paths = error.details.map((d: { path: string }) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['body.email', 'body.password', 'body.lat', 'body.lng']));
  });

  it('rejects missing and forged tokens', async () => {
    const missing = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(missing.statusCode).toBe(401);

    const forged = app.jwt.sign({ sub: 'x', role: 'admin' }, { key: 'another-secret-entirely' } as never);
    const res = await app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(forged) });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('INVALID_TOKEN');
  });
});
