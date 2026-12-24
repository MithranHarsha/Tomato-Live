import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/lib/db.js';
import { redis } from '../src/lib/redis.js';
import { dispatchOrder } from '../src/modules/dispatch/engine.js';
import { createActors, createTestApp, north, ping, readyOrder, setStatus, type EvalActors } from './helpers.js';

let app: FastifyInstance;
let actors: EvalActors;
type Rider = EvalActors['riders'][number];

beforeAll(async () => {
  app = await createTestApp();
});
// Fresh riders each time, so no test inherits another's load or offers.
beforeEach(async () => {
  await redis.flushdb();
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
