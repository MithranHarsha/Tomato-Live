import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pool } from '../src/lib/db.js';
import { redis } from '../src/lib/redis.js';
import { findDispatchable } from '../src/modules/dispatch/reconcile.js';
import { startDispatcher } from '../src/modules/dispatch/worker.js';
import { answerOffer, createActors, createTestApp, listOffers, north, ping, readyOrder } from './helpers.js';

let app: FastifyInstance;
let stop: () => Promise<void>;

beforeAll(async () => {
  app = await createTestApp();
  stop = startDispatcher(app.log);
});
afterAll(async () => {
  await stop();
  await app.close();
});

const soon = { timeout: 5_000, interval: 25 };

describe('dispatch worker', () => {
  it('takes a ready order from rider to rider without anyone calling it', async () => {
    const actors = await createActors(app, { riders: 3, restaurants: 1, customers: 1 });
    const [a, b, c] = actors.riders;
    await ping(app, a!, north(0.5));
    await ping(app, b!, north(1));
    await ping(app, c!, north(2));

    const started = Date.now();
    const orderId = await readyOrder(app, actors);
    const first = await vi.waitUntil(async () => (await listOffers(app, a!))[0], soon);
    expect(first.order_id).toBe(orderId);
    expect(Date.now() - started).toBeLessThan(1_000);

    // A rejection moves it on, and so does silence.
    await answerOffer(app, a!, first.offer_id, 'reject');
    const second = await vi.waitUntil(async () => (await listOffers(app, b!))[0], soon);
    await pool.query('UPDATE offers SET expires_at = clock_timestamp() WHERE id = $1', [second.offer_id]);
    const third = await vi.waitUntil(async () => (await listOffers(app, c!))[0], soon);
    expect((await answerOffer(app, c!, third.offer_id)).statusCode).toBe(200);
  });

  it('schedules the timeout for 30 seconds after the offer', async () => {
    // Riders from the test above could be offered this order as a second one on their way.
    await redis.del('riders:geo', 'riders:seen');
    const actors = await createActors(app, { riders: 1, restaurants: 1, customers: 1 });
    await ping(app, actors.riders[0]!, north(0.01));
    await readyOrder(app, actors);
    const offer = await vi.waitUntil(async () => (await listOffers(app, actors.riders[0]!))[0], soon);
    const job = await vi.waitUntil(async () => {
      const hash = await redis.hgetall(`bull:dispatch:timeout-${offer.offer_id}`);
      return hash.delay ? hash : undefined;
    }, soon);
    expect(job.delay).toBe('30000');
  });

  it('assigns a waiting order when a rider comes online later', async () => {
    const actors = await createActors(app, { riders: 1, restaurants: 1, customers: 1, near: { lat: 28.6, lng: 77.2 } });
    const orderId = await readyOrder(app, actors);
    await ping(app, actors.riders[0]!, { lat: 28.6, lng: 77.2 });
    const offer = await vi.waitUntil(async () => (await listOffers(app, actors.riders[0]!))[0], soon);
    expect(offer.order_id).toBe(orderId);
  });
});

describe('finding orders worth dispatching', () => {
  it('takes no more orders than riders have room for, longest-waiting first', async () => {
    await stop();
    await pool.query('DELETE FROM orders');
    await redis.flushdb();
    const actors = await createActors(app, { riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(await readyOrder(app, actors));
    expect(await findDispatchable()).toEqual([]);

    await ping(app, actors.riders[0]!, north(1));
    expect(await findDispatchable()).toEqual(ids.slice(0, 2));
  });

  it('does not let an order out of reach take a rider from a nearer one', async () => {
    await pool.query('DELETE FROM orders');
    await redis.flushdb();
    const far = await createActors(app, { restaurants: 1, customers: 1, near: north(8) });
    const near = await createActors(app, { riders: 1, restaurants: 1, customers: 1, rider_capacity: 1 });
    await ping(app, near.riders[0]!, north(0));
    await readyOrder(app, far);
    const reachable = await readyOrder(app, near);
    expect(await findDispatchable()).toContain(reachable);
  });
});
