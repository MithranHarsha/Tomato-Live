import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/lib/db.js';
import { redis } from '../src/lib/redis.js';
import { dispatchOrder } from '../src/modules/dispatch/engine.js';
import {
  answerOffer,
  bearer,
  createActors,
  createTestApp,
  listOffers,
  north,
  ping,
  readyOrder,
  setStatus,
  type EvalActors,
} from './helpers.js';

let app: FastifyInstance;
let actors: EvalActors;
type Rider = EvalActors['riders'][number];

beforeAll(async () => {
  app = await createTestApp();
});
// Fresh riders and no waiting orders, so no test inherits another's load or demand.
beforeEach(async () => {
  await redis.flushdb();
  await pool.query('DELETE FROM orders');
  actors = await createActors(app, { riders: 3, restaurants: 1, customers: 1, rider_capacity: 2 });
});
afterAll(async () => {
  await app.close();
});

const riders = () => actors.riders as [Rider, Rider, Rider];
const timeOut = (orderId: string) =>
  pool.query(`UPDATE offers SET expires_at = clock_timestamp() WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
const offerStatuses = async (orderId: string) =>
  (
    await pool.query<{ status: string }>('SELECT status FROM offers WHERE order_id = $1 ORDER BY created_at', [orderId])
  ).rows.map((r) => r.status);

describe('offering orders', () => {
  it('offers to the nearest rider, whatever order they came online in', async () => {
    const [a, b, c] = riders();
    await ping(app, a, north(3));
    await ping(app, b, north(0.5));
    await ping(app, c, north(1.5));
    expect(await dispatchOrder(await readyOrder(app, actors))).toMatchObject({ outcome: 'offered', riderId: b.id });
  });

  it('ignores riders outside the radius or offline', async () => {
    const orderId = await readyOrder(app, actors);
    expect(await dispatchOrder(orderId)).toEqual({ outcome: 'no_rider' });
    await ping(app, riders()[0], north(8));
    expect(await dispatchOrder(orderId)).toEqual({ outcome: 'no_rider' });
    await ping(app, riders()[0], north(4));
    expect(await dispatchOrder(orderId)).toMatchObject({ outcome: 'offered' });
  });

  it('waits while an offer is open, then moves on to each next rider in turn', async () => {
    const [a, b, c] = riders();
    await ping(app, a, north(0.5));
    await ping(app, b, north(1));
    await ping(app, c, north(2));
    const orderId = await readyOrder(app, actors);

    // After everyone has had a turn it starts again from the nearest.
    for (const expected of [a, b, c, a]) {
      expect(await dispatchOrder(orderId)).toMatchObject({ outcome: 'offered', riderId: expected.id });
      expect(await dispatchOrder(orderId)).toEqual({ outcome: 'waiting' });
      await timeOut(orderId);
    }
    expect(await offerStatuses(orderId)).toEqual(['EXPIRED', 'EXPIRED', 'EXPIRED', 'PENDING']);
  });

  it('counts open offers towards capacity', async () => {
    const [near, far] = riders();
    await ping(app, near, north(0.5));
    await ping(app, far, north(2));
    const offeredTo: string[] = [];
    for (let i = 0; i < 4; i++) {
      const result = await dispatchOrder(await readyOrder(app, actors));
      if (result.outcome === 'offered') offeredTo.push(result.riderId);
    }
    expect(offeredTo).toEqual([near.id, near.id, far.id, far.id]);
    expect(await dispatchOrder(await readyOrder(app, actors))).toEqual({ outcome: 'no_rider' });
  });

  it('withdraws the offer when the order is cancelled', async () => {
    await ping(app, riders()[0], north(1));
    const orderId = await readyOrder(app, actors);
    await dispatchOrder(orderId);
    await setStatus(app, orderId, actors.restaurants[0]!.token, 'CANCELLED');
    expect(await offerStatuses(orderId)).toEqual(['WITHDRAWN']);
    expect(await dispatchOrder(orderId)).toEqual({ outcome: 'settled' });
  });
});

describe('answering offers', () => {
  /** Two riders in range, one order offered to the nearer one. */
  async function offered() {
    const [near, far] = riders();
    await ping(app, near, north(0.5));
    await ping(app, far, north(1));
    const orderId = await readyOrder(app, actors);
    await dispatchOrder(orderId);
    const [offer] = await listOffers(app, near);
    return { near, far, orderId, offerId: offer!.offer_id, offer: offer! };
  }

  const getOrder = async (id: string) =>
    (
      await app.inject({ method: 'GET', url: `/api/orders/${id}`, headers: bearer(actors.customers[0]!.token) })
    ).json();

  it('assigns the order on accept, through to delivery', async () => {
    const { near, orderId, offerId, offer } = await offered();
    expect(offer).toMatchObject({ order_id: orderId, distance_m: expect.any(Number), expires_at: expect.any(String) });

    const res = await answerOffer(app, near, offerId);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ offer_id: offerId, order_id: orderId, rider_id: near.id, status: 'ACCEPTED' });
    expect(await getOrder(orderId)).toMatchObject({ status: 'READY', rider_id: near.id });
    expect(await listOffers(app, near)).toEqual([]);

    expect((await setStatus(app, orderId, near.token, 'PICKED_UP')).statusCode).toBe(200);
    expect((await setStatus(app, orderId, near.token, 'DELIVERED')).statusCode).toBe(200);
  });

  it('refuses an accept after the timeout, before and after the worker notices', async () => {
    const { near, far, orderId, offerId } = await offered();
    await timeOut(orderId);
    expect(await listOffers(app, near)).toEqual([]);
    expect((await answerOffer(app, near, offerId)).json().error.code).toBe('OFFER_EXPIRED');

    expect(await dispatchOrder(orderId)).toMatchObject({ outcome: 'offered', riderId: far.id });
    const late = await answerOffer(app, near, offerId);
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('OFFER_EXPIRED');

    const [next] = await listOffers(app, far);
    expect((await answerOffer(app, far, next!.offer_id)).statusCode).toBe(200);
    expect((await getOrder(orderId)).rider_id).toBe(far.id);
  });

  it('moves straight to the next rider after a rejection', async () => {
    const { near, far, orderId, offerId } = await offered();
    expect((await answerOffer(app, near, offerId, 'reject')).json().status).toBe('REJECTED');
    expect((await answerOffer(app, near, offerId)).json().error.code).toBe('OFFER_ALREADY_REJECTED');
    expect(await dispatchOrder(orderId)).toMatchObject({ outcome: 'offered', riderId: far.id });
  });

  it('refuses offers that are withdrawn, answered or somebody else\'s', async () => {
    const { near, far, orderId, offerId } = await offered();
    expect((await answerOffer(app, far, offerId)).json().error.code).toBe('OFFER_NOT_FOUND');
    expect((await answerOffer(app, { id: near.id, token: far.token }, offerId)).statusCode).toBe(403);
    expect((await answerOffer(app, near, near.id)).statusCode).toBe(404);

    await setStatus(app, orderId, actors.restaurants[0]!.token, 'CANCELLED');
    expect((await answerOffer(app, near, offerId)).json().error.code).toBe('OFFER_WITHDRAWN');
  });
});

describe('looking beyond the closest riders', () => {
  it('reaches a free rider when the closest ones are all full or already declined', async () => {
    await pool.query('DELETE FROM orders');
    await redis.flushdb();
    const actors = await createActors(app, { riders: 42, restaurants: 1, customers: 1, rider_capacity: 1 });
    const free = actors.riders[41]!;
    await Promise.all(actors.riders.map((r, i) => ping(app, r, north(0.1 + i * 0.05))));
    await pool.query('UPDATE riders SET active_orders = 1 WHERE id = ANY($1::uuid[]) AND id <> $2', [
      actors.riders.slice(1).map((r) => r.id),
      free.id,
    ]);

    const orderId = await readyOrder(app, actors);
    const first = await dispatchOrder(orderId);
    expect(first).toMatchObject({ outcome: 'offered', riderId: actors.riders[0]!.id });
    await pool.query(`UPDATE offers SET status = 'REJECTED' WHERE order_id = $1`, [orderId]);
    // The nearest rider is free again but has declined, so the farthest one comes first.
    expect(await dispatchOrder(orderId)).toMatchObject({ outcome: 'offered', riderId: free.id });
  });
});
