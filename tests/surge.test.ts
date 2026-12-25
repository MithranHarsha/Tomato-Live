import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { query } from '../src/lib/db.js';
import { redis } from '../src/lib/redis.js';
import { dispatchOrder } from '../src/modules/dispatch/engine.js';
import { bearer, CENTER, createActors, createTestApp, north, ping, readyOrder, type EvalActors } from './helpers.js';

let app: FastifyInstance;
let actors: EvalActors;
beforeAll(async () => {
  app = await createTestApp();
});
beforeEach(async () => {
  await redis.flushdb();
  await query('DELETE FROM orders');
  actors = await createActors(app, { riders: 2, restaurants: 1, customers: 1, rider_capacity: 1 });
});
afterAll(() => app.close());

const demand = async () =>
  (
    await app.inject({
      method: 'GET',
      url: `/api/dispatch/demand?lat=${CENTER.lat}&lng=${CENTER.lng}`,
      headers: bearer(actors.restaurants[0]!.token),
    })
  ).json();

async function readyOrders(count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push(await readyOrder(app, actors));
  return ids;
}

/** Makes an order look as if it became ready a while ago. */
const waitedFor = (id: string, seconds: number) =>
  query(`UPDATE orders SET updated_at = now() - $2 * interval '1 second' WHERE id = $1`, [id, seconds]);

describe('surge', () => {
  it('starts when waiting orders outnumber free riders, and ends when they do not', async () => {
    await readyOrders(2);
    expect(await demand()).toEqual({ surge: false, waiting_orders: 2, free_slots: 0, search_radius_m: 5000 });
    await readyOrders(1);
    expect(await demand()).toEqual({ surge: true, waiting_orders: 3, free_slots: 0, search_radius_m: 10000 });

    const more = await createActors(app, { riders: 3 });
    for (const rider of more.riders) await ping(app, rider, north(1));
    expect(await demand()).toMatchObject({ surge: false, waiting_orders: 3, free_slots: 6 });
  });

  it('looks for riders further away', async () => {
    const rider = actors.riders[0]!;
    await ping(app, rider, north(8));
    const [first] = await readyOrders(2);
    expect(await dispatchOrder(first!)).toEqual({ outcome: 'no_rider' });
    await readyOrders(1);
    await waitedFor(first!, 20);
    expect(await dispatchOrder(first!)).toMatchObject({ outcome: 'offered', riderId: rider.id });
  });

  it('gives the free rider to the order that waited longest', async () => {
    await ping(app, actors.riders[0]!, north(1));
    const [oldest, , newest] = await readyOrders(3);
    expect(await dispatchOrder(newest!)).toEqual({ outcome: 'no_rider' });
    expect(await dispatchOrder(oldest!)).toMatchObject({ outcome: 'offered' });
  });

  it('never holds an order back for long', async () => {
    await ping(app, actors.riders[0]!, north(1));
    const [oldest, middle, newest] = await readyOrders(3);
    await waitedFor(oldest!, 60);
    await waitedFor(middle!, 50);
    await waitedFor(newest!, 4);
    expect(await dispatchOrder(newest!)).toMatchObject({ outcome: 'offered' });
  });
});
