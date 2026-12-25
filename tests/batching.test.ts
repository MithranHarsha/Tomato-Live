import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { query } from '../src/lib/db.js';
import { redis } from '../src/lib/redis.js';
import { dispatchOrder } from '../src/modules/dispatch/engine.js';
import { batchCost, planRoute, type Job } from '../src/modules/dispatch/route.js';
import { loadTrackedOrder, presentTracking } from '../src/modules/tracking/state.js';
import {
  answerOffer,
  bearer,
  CENTER,
  createActors,
  createTestApp,
  listOffers,
  north,
  ping,
  readyOrder,
  setStatus,
  type EvalActors,
} from './helpers.js';

const job = (orderId: string, km: number, collected = false): Job => ({
  orderId,
  pickup: collected ? null : CENTER,
  dropoff: north(km),
});
const LIMITS = { addedShare: 0.5, delaySeconds: 300 };
const names = (route: ReturnType<typeof planRoute>) => route.map((s) => `${s.type} ${s.orderId}`);

describe('route planning', () => {
  it('collects both orders in one stop and delivers the nearer one first', () => {
    const route = planRoute(north(-1), [job('far', 3), job('near', 2)]);
    expect(names(route)).toEqual(['pickup far', 'pickup near', 'dropoff near', 'dropoff far']);
    expect(route[0]!.seconds).toBe(route[1]!.seconds);
  });

  it('delivers food already on board on the way', () => {
    const route = planRoute(north(-2), [job('b', -1, true), job('a', 2)]);
    expect(names(route)).toEqual(['dropoff b', 'pickup a', 'dropoff a']);
  });

  it('only batches orders that are on the way', () => {
    expect(batchCost(CENTER, [job('a', 2)], job('b', 3), LIMITS)).toBeGreaterThan(0);
    expect(batchCost(CENTER, [job('a', 2)], job('b', -3), LIMITS)).toBeNull();
    expect(batchCost(CENTER, [], job('b', 3), LIMITS)).toBeNull();
    // The rider left long ago, so going back would keep the first customer waiting.
    expect(batchCost(north(2.9), [job('a', 3, true)], job('b', 3), { ...LIMITS, addedShare: 9 })).toBeNull();
    expect(batchCost(north(2), [job('a', 2.2, true)], job('b', -3), LIMITS)).toBeNull();
  });
});

describe('batching orders', () => {
  let app: FastifyInstance;
  let actors: EvalActors;
  beforeAll(async () => {
    app = await createTestApp();
  });
  beforeEach(async () => {
    await redis.flushdb();
    await query('DELETE FROM orders');
    actors = await createActors(app, { riders: 2, restaurants: 1, customers: 1 });
  });
  afterAll(() => app.close());

  /** The first rider has an order going 2 km north; the second one waits closer to the restaurant. */
  async function oneOnTheWay() {
    const [busy, idle] = actors.riders as [EvalActors['riders'][0], EvalActors['riders'][0]];
    await ping(app, busy, north(1));
    const first = await readyOrder(app, actors, north(2));
    await dispatchOrder(first);
    await answerOffer(app, busy, (await listOffers(app, busy))[0]!.offer_id);
    await ping(app, idle, north(0.2));
    return { busy, idle, first };
  }

  it('gives a second order on the same route to the same rider', async () => {
    const { busy, first } = await oneOnTheWay();
    const second = await readyOrder(app, actors, north(3));
    expect(await dispatchOrder(second)).toMatchObject({ outcome: 'offered', riderId: busy.id });
    const [offer] = await listOffers(app, busy);
    expect(offer).toMatchObject({ order_id: second, batched: true });
    await answerOffer(app, busy, offer!.offer_id);

    const res = await app.inject({ method: 'GET', url: `/api/riders/${busy.id}/route`, headers: bearer(busy.token) });
    expect(res.json().stops.map((s: any) => [s.type, s.order_id])).toEqual([
      ['pickup', first],
      ['pickup', second],
      ['dropoff', first],
      ['dropoff', second],
    ]);
  });

  it('gives an order going the other way to the nearest rider as usual', async () => {
    const { idle } = await oneOnTheWay();
    const second = await readyOrder(app, actors, north(-3));
    expect(await dispatchOrder(second)).toMatchObject({ outcome: 'offered', riderId: idle.id });
    expect((await listOffers(app, idle))[0]).toMatchObject({ batched: false });
  });

  it('counts the stop before yours in the ETA', async () => {
    const { busy } = await oneOnTheWay();
    const second = await readyOrder(app, actors, north(3));
    await dispatchOrder(second);
    await answerOffer(app, busy, (await listOffers(app, busy))[0]!.offer_id);

    const position = { ...north(1), at: Date.now() };
    const tracked = await loadTrackedOrder(second);
    const shared = presentTracking(tracked, position).eta_seconds!;
    const alone = presentTracking({ ...tracked, jobs: [] }, position).eta_seconds!;
    expect(shared - alone).toBe(60);
  });

  it('plans no stops for a rider who has finished', async () => {
    const { busy, first } = await oneOnTheWay();
    await setStatus(app, first, busy.token, 'PICKED_UP');
    await setStatus(app, first, busy.token, 'DELIVERED');
    const get = (token: string) =>
      app.inject({ method: 'GET', url: `/api/riders/${busy.id}/route`, headers: bearer(token) });
    expect((await get(busy.token)).json()).toEqual({ stops: [] });
    expect((await get(actors.riders[1]!.token)).statusCode).toBe(403);
  });
});
