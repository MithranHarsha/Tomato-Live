import type { FastifyInstance } from 'fastify';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/lib/db.js';
import { redis } from '../src/lib/redis.js';
import { dispatchOrder } from '../src/modules/dispatch/engine.js';
import {
  answerOffer,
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

beforeAll(async () => {
  app = await createTestApp();
});
beforeEach(async () => {
  await redis.flushdb();
  await pool.query('DELETE FROM orders');
});
afterAll(async () => {
  await app.close();
});

const setup = async (riders: number, orders: number) => {
  const actors = await createActors(app, { riders, restaurants: 1, customers: 1, rider_capacity: 2 });
  await Promise.all(actors.riders.map((r, i) => ping(app, r, north(0.1 + (i % 40) / 20))));
  const orderIds = await Promise.all(Array.from({ length: orders }, () => readyOrder(app, actors)));
  // Long enough ago that no order gives way to another in a surge.
  await pool.query(`UPDATE orders SET updated_at = now() - interval '1 minute'`);
  return { actors, orderIds };
};

/** What must hold at every moment, checked against the database rather than API responses. */
async function assertInvariants(actors: EvalActors): Promise<void> {
  const riderIds = actors.riders.map((r) => r.id);
  const { rows } = await pool.query<{ capacity: number; active: number; carrying: number; open: number }>(
    `SELECT r.capacity, r.active_orders AS active,
            (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')) AS carrying,
            (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING') AS open
     FROM riders r WHERE r.id = ANY($1::uuid[])`,
    [riderIds],
  );
  for (const r of rows) {
    expect(r.active).toBe(r.carrying);
    expect(r.carrying + r.open).toBeLessThanOrEqual(r.capacity);
  }
  const mismatched = await pool.query(
    `SELECT f.order_id FROM offers f JOIN orders o ON o.id = f.order_id
     WHERE f.rider_id = ANY($1::uuid[]) AND f.status = 'ACCEPTED' AND o.rider_id IS DISTINCT FROM f.rider_id`,
    [riderIds],
  );
  expect(mismatched.rows).toEqual([]);
}

describe('dispatch races', () => {
  it('makes one offer when many workers dispatch the same order', async () => {
    const { actors, orderIds } = await setup(5, 1);
    const results = await Promise.all(Array.from({ length: 30 }, () => dispatchOrder(orderIds[0]!)));
    expect(results.filter((r) => r.outcome === 'offered')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'waiting')).toHaveLength(29);
    await assertInvariants(actors);
  });

  it('never offers riders more than they can carry when orders compete for them', async () => {
    const { actors, orderIds } = await setup(5, 40);
    const results = await Promise.all([...orderIds, ...orderIds].map((id) => dispatchOrder(id)));
    // Five riders with room for two each.
    expect(results.filter((r) => r.outcome === 'offered')).toHaveLength(10);
    await assertInvariants(actors);
  });

  it('accepts an offer once however many times it is submitted', async () => {
    const { actors, orderIds } = await setup(1, 1);
    const rider = actors.riders[0]!;
    await dispatchOrder(orderIds[0]!);
    const [offer] = await listOffers(app, rider);
    const codes = (
      await Promise.all(Array.from({ length: 20 }, () => answerOffer(app, rider, offer!.offer_id)))
    ).map((r) => r.statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(19);
    await assertInvariants(actors);
  });

  it('holds the capacity limit even if a rider somehow has too many offers', async () => {
    const { actors, orderIds } = await setup(1, 8);
    const rider = actors.riders[0]!;
    // Bypasses the engine, which would never create these.
    await pool.query(
      `INSERT INTO offers (order_id, rider_id, distance_m, expires_at)
       SELECT id, $2, 0, now() + interval '30 seconds' FROM unnest($1::uuid[]) AS id`,
      [orderIds, rider.id],
    );
    const offers = await listOffers(app, rider);
    expect(offers).toHaveLength(8);
    const responses = await Promise.all(offers.map((o) => answerOffer(app, rider, o.offer_id)));
    expect(responses.filter((r) => r.statusCode === 200)).toHaveLength(2);
    expect(responses.filter((r) => r.statusCode === 409).map((r) => r.json().error.code)).toEqual(
      Array(6).fill('RIDER_AT_CAPACITY'),
    );
  });

  it('settles accept against timeout with exactly one winner', async () => {
    const { actors, orderIds } = await setup(20, 20);
    const byId = new Map(actors.riders.map((r) => [r.id, r]));
    for (const [i, orderId] of orderIds.entries()) {
      const first = await dispatchOrder(orderId);
      if (first.outcome !== 'offered') throw new Error(`expected an offer, got ${first.outcome}`);
      // The timeout lands a little later each round, so both sides get to win.
      const expire = sleep(i / 4)
        .then(() => pool.query('UPDATE offers SET expires_at = clock_timestamp() WHERE id = $1', [first.offerId]))
        .then(() => dispatchOrder(orderId));
      const [res, next] = await Promise.all([answerOffer(app, byId.get(first.riderId)!, first.offerId), expire]);

      // Either the rider got it and nobody else was asked, or they were too late and it moved on.
      expect([res.statusCode, next.outcome]).toEqual(res.statusCode === 200 ? [200, 'settled'] : [409, 'offered']);
    }
    await assertInvariants(actors);
  });

  it('settles accept against cancellation without leaking rider capacity', async () => {
    const { actors, orderIds } = await setup(10, 15);
    const byId = new Map(actors.riders.map((r) => [r.id, r]));
    await Promise.all(
      orderIds.map(async (orderId) => {
        const result = await dispatchOrder(orderId);
        if (result.outcome !== 'offered') throw new Error(`expected an offer, got ${result.outcome}`);
        await Promise.all([
          answerOffer(app, byId.get(result.riderId)!, result.offerId),
          setStatus(app, orderId, actors.restaurants[0]!.token, 'CANCELLED'),
        ]);
      }),
    );
    const { rows } = await pool.query<{ load: number }>(
      'SELECT sum(active_orders) AS load FROM riders WHERE id = ANY($1::uuid[])',
      [actors.riders.map((r) => r.id)],
    );
    expect(rows[0]!.load).toBe(0);
    await assertInvariants(actors);
  });
});
