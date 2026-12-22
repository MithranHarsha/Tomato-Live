import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/lib/db.js';
import { bearer, createActors, createTestApp, postOrder, sampleOrder, type EvalActors } from './helpers.js';

let app: FastifyInstance;
let actors: EvalActors;
let customer: { id: string; token: string };
let restaurant: { id: string; token: string };
let rider: { id: string; token: string };

beforeAll(async () => {
  app = await createTestApp();
  actors = await createActors(app, { riders: 2, restaurants: 2, customers: 2 });
  customer = actors.customers[0]!;
  restaurant = actors.restaurants[0]!;
  rider = actors.riders[0]!;
});
afterAll(async () => {
  await app.close();
});

async function newOrder(opts: { paid?: boolean } = {}): Promise<string> {
  const res = await postOrder(app, customer.token, randomUUID(), sampleOrder(restaurant.id));
  const { id } = res.json();
  if (opts.paid) await pool.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [id]);
  return id;
}

/** Stands in for dispatch: gives the order to the rider and counts it against their load. */
async function assignRider(orderId: string): Promise<void> {
  await pool.query('UPDATE orders SET rider_id = $2 WHERE id = $1', [orderId, rider.id]);
  await pool.query('UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1', [rider.id]);
}

const riderLoad = async () =>
  (await pool.query<{ n: number }>('SELECT active_orders AS n FROM riders WHERE id = $1', [rider.id])).rows[0]!.n;

const setStatus = (id: string, token: string, status: string, reason?: string) =>
  app.inject({ method: 'POST', url: `/api/orders/${id}/status`, headers: bearer(token), payload: { status, reason } });

const getOrder = (id: string, token: string) =>
  app.inject({ method: 'GET', url: `/api/orders/${id}`, headers: bearer(token) });

describe('POST /api/orders/:id/status', () => {
  it('walks an order from PLACED to DELIVERED and frees the rider', async () => {
    const id = await newOrder({ paid: true });
    expect((await setStatus(id, restaurant.token, 'ACCEPTED')).json().status).toBe('ACCEPTED');
    expect((await setStatus(id, restaurant.token, 'READY')).json().status).toBe('READY');
    await assignRider(id);
    expect(await riderLoad()).toBe(1);
    expect((await setStatus(id, rider.token, 'PICKED_UP')).json().status).toBe('PICKED_UP');
    const done = await setStatus(id, rider.token, 'DELIVERED');
    expect(done.statusCode).toBe(200);
    expect(done.json().history.map((h: { status: string }) => h.status)).toEqual([
      'PLACED',
      'ACCEPTED',
      'READY',
      'PICKED_UP',
      'DELIVERED',
    ]);
    expect(await riderLoad()).toBe(0);
  });

  it('refuses to accept an unpaid order', async () => {
    const id = await newOrder();
    const res = await setStatus(id, restaurant.token, 'ACCEPTED');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('PAYMENT_REQUIRED');
  });

  it('rejects skipped, repeated and backward transitions without changing the order', async () => {
    const id = await newOrder({ paid: true });
    for (const status of ['READY', 'PICKED_UP', 'DELIVERED', 'PLACED']) {
      const res = await setStatus(id, restaurant.token, status);
      expect(res.statusCode, status).toBe(409);
      expect(res.json().error.code).toBe('ILLEGAL_TRANSITION');
    }
    await setStatus(id, restaurant.token, 'ACCEPTED');
    expect((await setStatus(id, restaurant.token, 'ACCEPTED')).statusCode).toBe(409);

    const order = (await getOrder(id, customer.token)).json();
    expect(order.status).toBe('ACCEPTED');
    expect(order.history).toHaveLength(2);
  });

  it('applies the cancellation rules', async () => {
    const early = await newOrder();
    const cancelled = await setStatus(early, customer.token, 'CANCELLED', 'Changed my mind');
    expect(cancelled.json().status).toBe('CANCELLED');
    expect(cancelled.json().history.at(-1)).toMatchObject({ by: 'customer', reason: 'Changed my mind' });
    expect((await setStatus(early, restaurant.token, 'ACCEPTED')).statusCode).toBe(409);

    const cooking = await newOrder({ paid: true });
    await setStatus(cooking, restaurant.token, 'ACCEPTED');
    expect((await setStatus(cooking, customer.token, 'CANCELLED')).statusCode).toBe(403);
    await setStatus(cooking, restaurant.token, 'READY');
    await assignRider(cooking);
    expect((await setStatus(cooking, restaurant.token, 'CANCELLED')).statusCode).toBe(200);
    expect(await riderLoad()).toBe(0);

    const onTheWay = await newOrder({ paid: true });
    await setStatus(onTheWay, restaurant.token, 'ACCEPTED');
    await setStatus(onTheWay, restaurant.token, 'READY');
    await assignRider(onTheWay);
    await setStatus(onTheWay, rider.token, 'PICKED_UP');
    expect((await setStatus(onTheWay, restaurant.token, 'CANCELLED')).statusCode).toBe(409);
    await setStatus(onTheWay, rider.token, 'DELIVERED');
  });

  it('lets exactly one of many racing requests through', async () => {
    const id = await newOrder({ paid: true });
    const accepts = Array.from({ length: 10 }, () => setStatus(id, restaurant.token, 'ACCEPTED'));
    const cancels = Array.from({ length: 10 }, () => setStatus(id, customer.token, 'CANCELLED'));
    const codes = (await Promise.all([...accepts, ...cancels])).map((r) => r.statusCode);
    // A restaurant may cancel an ACCEPTED order, a customer may not, so only one request can win.
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect((await getOrder(id, customer.token)).json().history).toHaveLength(2);
  });

  it('only lets the people on the order change it', async () => {
    const id = await newOrder({ paid: true });
    expect((await setStatus(id, actors.restaurants[1]!.token, 'ACCEPTED')).statusCode).toBe(403);
    expect((await setStatus(id, customer.token, 'ACCEPTED')).statusCode).toBe(403);
    await setStatus(id, restaurant.token, 'ACCEPTED');
    await setStatus(id, restaurant.token, 'READY');
    expect((await setStatus(id, rider.token, 'PICKED_UP')).statusCode).toBe(403);

    const admin = app.signToken({ sub: randomUUID(), role: 'admin' });
    expect((await setStatus(id, admin, 'PICKED_UP')).json().error.code).toBe('NO_RIDER_ASSIGNED');
  });
});

describe('GET /api/orders/:id', () => {
  it('is visible to participants only', async () => {
    const id = await newOrder();
    expect((await getOrder(id, customer.token)).json()).toMatchObject({ id, status: 'PLACED', total: 198.99 });
    expect((await getOrder(id, restaurant.token)).statusCode).toBe(200);
    expect((await getOrder(id, actors.customers[1]!.token)).statusCode).toBe(403);
    expect((await getOrder(id, rider.token)).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/api/orders/${id}` })).statusCode).toBe(401);
  });

  it('distinguishes unknown orders from malformed ids', async () => {
    const missing = await getOrder(randomUUID(), customer.token);
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('ORDER_NOT_FOUND');
    expect((await getOrder('not-a-uuid', customer.token)).statusCode).toBe(400);
  });
});
