import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { redis } from '../src/lib/redis.js';
import { bearer, createActors, createTestApp, ping, north } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  // Mid-window, so no test is split across two minutes.
  vi.useFakeTimers({ toFake: ['Date'], now: Math.floor(Date.now() / 60_000) * 60_000 + 15_000 });
  app = await createTestApp();
});
afterEach(() => {
  env.RATE_LIMIT_PER_MINUTE = 1_200;
  vi.restoreAllMocks();
});
afterAll(async () => {
  vi.useRealTimers();
  await app.close();
});

const me = (token: string) => app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(token) });

describe('rate limits', () => {
  it('refuses a user over the limit without affecting anyone else', async () => {
    env.RATE_LIMIT_PER_MINUTE = 5;
    const { customers } = await createActors(app, { customers: 2 });
    const [busy, calm] = [customers[0]!, customers[1]!];
    const replies = await Promise.all(Array.from({ length: 12 }, () => me(busy.token)));
    expect(replies.filter((r) => r.statusCode === 200)).toHaveLength(5);

    const refused = replies.find((r) => r.statusCode === 429)!;
    expect(refused.json().error).toMatchObject({ code: 'RATE_LIMITED', request_id: expect.any(String) });
    expect(refused.headers).toMatchObject({ 'retry-after': '45', 'x-ratelimit-limit': '5', 'x-ratelimit-remaining': '0' });
    expect((await me(calm.token)).statusCode).toBe(200);
  });

  it('lets requests through again in the next minute', async () => {
    env.RATE_LIMIT_PER_MINUTE = 1;
    const token = (await createActors(app, { customers: 1 })).customers[0]!.token;
    expect([(await me(token)).statusCode, (await me(token)).statusCode]).toEqual([200, 429]);
    vi.setSystemTime(Date.now() + 60_000);
    expect((await me(token)).statusCode).toBe(200);
  });

  it('slows down password guessing', async () => {
    const guess = () =>
      app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'Admin@tomato.local', password: 'wrong' } });
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await guess()).statusCode);
    expect(codes.slice(0, 20)).toEqual(Array(20).fill(401));
    expect(codes[20]).toBe(429);
  });

  it('limits support questions more tightly', async () => {
    const token = (await createActors(app, { customers: 1 })).customers[0]!.token;
    const ask = () =>
      app.inject({ method: 'POST', url: '/api/support/ask', headers: bearer(token), payload: { question: 'Where?' } });
    const codes = (await Promise.all(Array.from({ length: 31 }, ask))).map((r) => r.statusCode);
    expect(codes.filter((c) => c === 429)).toHaveLength(1);
  });

  it('leaves room for a rider pinging and polling quickly', async () => {
    const rider = (await createActors(app, { riders: 1 })).riders[0]!;
    const codes = (await Promise.all(Array.from({ length: 300 }, () => ping(app, rider, north(1))))).map((r) => r.statusCode);
    expect(new Set(codes)).toEqual(new Set([200]));
  });

  it('lets requests through when the counter is unavailable', async () => {
    vi.spyOn(redis, 'multi').mockReturnValue({
      incr: () => ({ pexpire: () => ({ exec: () => Promise.reject(new Error('down')) }) }),
    } as never);
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'nobody@tomato.local', password: 'wrong' },
    });
    expect(res.statusCode).toBe(401);
  });
});
