import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query } from '../src/lib/db.js';
import { analyzeDelay } from '../src/modules/support/delays.js';
import type { Timeline } from '../src/modules/support/timeline.js';
import { bearer, CENTER, createActors, createTestApp, north, readyOrder } from './helpers.js';

const NOW = Date.parse('2026-01-01T12:00:00Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000);

/** A paid order with nothing else recorded; the ride to the customer takes about 8 minutes. */
const timeline = (t: Partial<Timeline>): Timeline => ({
  id: 'o1',
  status: 'PLACED',
  riderId: null,
  placedAt: ago(60),
  paidAt: ago(1),
  acceptedAt: null,
  readyAt: null,
  assignedAt: null,
  pickedUpAt: null,
  deliveredAt: null,
  cancelReason: null,
  missedOffers: 0,
  approachM: null,
  restaurant: CENTER,
  dropoff: north(2),
  ...t,
});
const analyze = (t: Partial<Timeline>, online = true) => analyzeDelay(timeline(t), online, NOW);

const cooked = { status: 'READY', paidAt: ago(40), acceptedAt: ago(39) } as const;
const assigned = { ...cooked, readyAt: ago(25), riderId: 'r1', assignedAt: ago(25), approachM: 0 } as const;

describe('delay reasons', () => {
  it.each([
    ['RESTAURANT_SLOW_TO_ACCEPT', { paidAt: ago(12) }, true],
    ['KITCHEN_DELAY', { status: 'ACCEPTED', paidAt: ago(31), acceptedAt: ago(30) }, true],
    ['NO_RIDER_AVAILABLE', { ...cooked, readyAt: ago(24) }, true],
    ['RIDERS_DECLINED', { ...cooked, readyAt: ago(24), missedOffers: 3 }, true],
    ['RIDER_SLOW_TO_PICKUP', assigned, true],
    ['RIDER_OFFLINE', assigned, false],
    ['SLOW_DELIVERY', { ...assigned, status: 'PICKED_UP', pickedUpAt: ago(24) }, true],
    ['RIDER_OFFLINE', { ...assigned, status: 'PICKED_UP', pickedUpAt: ago(24) }, false],
  ] as const)('%s', (reason, t, online) => {
    expect(analyze(t, online)).toMatchObject({ delayed: true, reason, ongoing: true });
  });

  it('measures how late the order is', () => {
    expect(analyze({ status: 'ACCEPTED', paidAt: ago(35), acceptedAt: ago(30) }).lateSeconds).toBe(15 * 60);
  });

  it('is on time while each stage is within its allowance', () => {
    expect(analyze({ status: 'ACCEPTED', paidAt: ago(12), acceptedAt: ago(10) })).toMatchObject({
      delayed: false,
      reason: null,
    });
  });

  it('lets a fast kitchen make up for a slow rider', () => {
    const t = { status: 'READY', paidAt: ago(12), acceptedAt: ago(12), readyAt: ago(6), missedOffers: 1 } as const;
    expect(analyze(t).delayed).toBe(false);
  });

  it('does not call an unpaid or cancelled order late', () => {
    expect(analyze({ paidAt: null }).delayed).toBe(false);
    expect(analyze({ status: 'CANCELLED', paidAt: ago(50) }).delayed).toBe(false);
  });

  it('blames the stage that was slow even after delivery', () => {
    const done = analyze({
      ...assigned,
      status: 'DELIVERED',
      acceptedAt: ago(100),
      paidAt: ago(101),
      pickedUpAt: ago(23),
      deliveredAt: ago(15),
    }, false);
    expect(done).toMatchObject({ delayed: true, reason: 'KITCHEN_DELAY', ongoing: false });
  });
});

describe('delay report', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await createTestApp();
  });
  afterAll(() => app.close());

  it('gives admins the late orders and totals per reason', async () => {
    const actors = await createActors(app, { restaurants: 1, customers: 1 });
    const [late] = [await readyOrder(app, actors), await readyOrder(app, actors)];
    await query(
      `UPDATE order_events SET created_at = created_at - interval '40 minutes' WHERE order_id = $1 AND to_status = 'ACCEPTED'`,
      [late],
    );
    await query(`UPDATE payment_events SET received_at = received_at - interval '40 minutes' WHERE order_id = $1`, [late]);

    const get = (token: string) =>
      app.inject({ method: 'GET', url: '/api/support/delays', headers: bearer(token) });
    const admin = app.signToken({ sub: '00000000-0000-4000-8000-000000000000', role: 'admin' });
    const res = await get(admin);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      orders_checked: 2,
      delayed: 1,
      by_reason: [{ reason: 'KITCHEN_DELAY', count: 1, average_late_minutes: 20 }],
      orders: [{ order_id: late, status: 'READY', reason: 'KITCHEN_DELAY', late_minutes: 20 }],
    });
    expect((await get(actors.customers[0]!.token)).statusCode).toBe(403);
  });
});
