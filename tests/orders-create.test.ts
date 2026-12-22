import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/lib/db.js';
import { bearer, createActors, createTestApp, postOrder, sampleOrder, type EvalActors } from './helpers.js';

let app: FastifyInstance;
let actors: EvalActors;
let customer: EvalActors['customers'][number];
let restaurantId: string;

beforeAll(async () => {
  app = await createTestApp();
  actors = await createActors(app, { riders: 1, restaurants: 2, customers: 2 });
  customer = actors.customers[0]!;
  restaurantId = actors.restaurants[0]!.id;
});
afterAll(async () => {
  await app.close();
});

const countByKey = async (key: string) =>
  (await pool.query<{ n: number }>('SELECT count(*) AS n FROM orders WHERE idempotency_key = $1', [key])).rows[0]!.n;

describe('POST /api/orders', () => {
  it('creates a PLACED, unpaid order with an exact total', async () => {
    const res = await postOrder(app, customer.token, 'create-1', sampleOrder(restaurantId));
    expect(res.statusCode).toBe(201);
    const order = res.json();
    expect(order).toMatchObject({ status: 'PLACED', payment_status: 'PENDING', total: 198.99, rider_id: null });
    expect(order.items).toHaveLength(2);
    expect(order.history).toHaveLength(1);
  });

  it('returns the original order when a request is retried', async () => {
    const first = await postOrder(app, customer.token, 'retry-1', sampleOrder(restaurantId));
    const second = await postOrder(app, customer.token, 'retry-1', sampleOrder(restaurantId));
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotency-replayed']).toBe('true');
    expect(second.json()).toEqual(first.json());
    expect(await countByKey('retry-1')).toBe(1);
  });

  it('creates one order when 25 identical requests arrive together', async () => {
    const responses = await Promise.all(
      Array.from({ length: 25 }, () => postOrder(app, customer.token, 'race-1', sampleOrder(restaurantId))),
    );
    expect(responses.map((r) => r.statusCode)).toEqual(Array(25).fill(201));
    expect(new Set(responses.map((r) => r.json().id)).size).toBe(1);
    expect(responses.filter((r) => !r.headers['idempotency-replayed'])).toHaveLength(1);
    expect(await countByKey('race-1')).toBe(1);
  });

  it('rejects a key reused for a different order', async () => {
    await postOrder(app, customer.token, 'reuse-1', sampleOrder(restaurantId));
    const res = await postOrder(app, customer.token, 'reuse-1', sampleOrder(actors.restaurants[1]!.id));
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('scopes keys to the customer', async () => {
    const a = await postOrder(app, customer.token, 'shared', sampleOrder(restaurantId));
    const b = await postOrder(app, actors.customers[1]!.token, 'shared', sampleOrder(restaurantId));
    expect(b.statusCode).toBe(201);
    expect(b.json().id).not.toBe(a.json().id);
  });

  it('requires the Idempotency-Key header', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: bearer(customer.token),
      payload: sampleOrder(restaurantId),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].path).toContain('idempotency-key');
  });

  it('rejects invalid items, unknown restaurants and closed restaurants', async () => {
    const item = { name: 'Tea', quantity: 1, price: 10 };
    for (const bad of [{ ...item, quantity: 0 }, { ...item, price: -5 }, { ...item, price: 1.999 }]) {
      const res = await postOrder(app, customer.token, 'bad', { restaurant_id: restaurantId, items: [bad] });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect((await postOrder(app, customer.token, 'bad', { restaurant_id: restaurantId, items: [] })).statusCode).toBe(400);

    const unknown = await postOrder(app, customer.token, 'unknown', sampleOrder(customer.id));
    expect(unknown.json().error.code).toBe('RESTAURANT_NOT_FOUND');

    const closed = actors.restaurants[1]!.id;
    await pool.query('UPDATE restaurants SET is_open = false WHERE id = $1', [closed]);
    const res = await postOrder(app, customer.token, 'closed', sampleOrder(closed));
    expect(res.json().error.code).toBe('RESTAURANT_CLOSED');
  });

  it('only lets customers place orders', async () => {
    for (const token of [actors.riders[0]!.token, actors.restaurants[0]!.token]) {
      expect((await postOrder(app, token, 'role', sampleOrder(restaurantId))).statusCode).toBe(403);
    }
    const anonymous = await app.inject({ method: 'POST', url: '/api/orders', payload: {} });
    expect(anonymous.statusCode).toBe(401);
  });
});
