import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/lib/db.js';
import { haversineMeters } from '../src/lib/geo.js';
import { bearer, createActors, createTestApp, type EvalActors } from './helpers.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await createTestApp();
});
afterAll(async () => {
  await app.close();
});

describe('POST /api/eval/actors', () => {
  it('creates actors with tokens in the documented shape', async () => {
    const actors = await createActors(app, { riders: 5, restaurants: 2, customers: 3, rider_capacity: 3 });

    expect(actors.riders).toHaveLength(5);
    expect(actors.restaurants).toHaveLength(2);
    expect(actors.customers).toHaveLength(3);
    for (const r of actors.riders) {
      expect(r).toEqual({ id: expect.any(String), token: expect.any(String), capacity: 3 });
    }

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(actors.riders[0]!.token) });
    expect(me.json()).toMatchObject({ id: actors.riders[0]!.id, role: 'rider' });

    const cust = await app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(actors.customers[0]!.token) });
    expect(cust.json().role).toBe('customer');
  });

  it('places restaurants at the requested point, customers around it, and leaves riders offline', async () => {
    const near = { lat: 28.6139, lng: 77.209 };
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 20, customers: 20, near, rider_capacity: 2 },
    });
    const { riders, restaurants, customers } = res.json() as EvalActors;

    for (const [table, actors, maxM] of [
      ['restaurants', restaurants, 51],
      ['customers', customers, 2_010],
    ] as const) {
      const { rows } = await pool.query<{ lat: number; lng: number }>(
        `SELECT lat, lng FROM ${table} WHERE id = ANY($1::uuid[])`,
        [actors.map((a) => a.id)],
      );
      expect(rows).toHaveLength(20);
      for (const row of rows) expect(haversineMeters(near, row)).toBeLessThanOrEqual(maxM);
    }

    const rider = riders[0]!;
    const status = await app.inject({ method: 'GET', url: `/api/riders/${rider.id}`, headers: bearer(rider.token) });
    expect(status.json()).toMatchObject({ online: false, location: null });
  });

  it('creates a hundred riders quickly', async () => {
    const started = Date.now();
    const actors = await createActors(app, { riders: 100, restaurants: 20, customers: 100 });
    expect(actors.riders).toHaveLength(100);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('validates the request', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: -1, near: { lat: 200, lng: 0 } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });
});
