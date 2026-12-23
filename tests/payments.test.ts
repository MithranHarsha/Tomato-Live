import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/lib/db.js';
import { signPayload } from '../src/modules/payments/signature.js';
import {
  bearer,
  createActors,
  createTestApp,
  paymentEvent,
  postOrder,
  postWebhook,
  sampleOrder,
  WEBHOOK_SECRET,
  type EvalActors,
} from './helpers.js';

let app: FastifyInstance;
let actors: EvalActors;
const TOTAL = 198.99;

beforeAll(async () => {
  app = await createTestApp();
  actors = await createActors(app, { restaurants: 1, customers: 1 });
});
afterAll(async () => {
  await app.close();
});

async function newOrder(): Promise<string> {
  const res = await postOrder(app, actors.customers[0]!.token, randomUUID(), sampleOrder(actors.restaurants[0]!.id));
  return res.json().id;
}

const setStatus = (id: string, token: string, status: string) =>
  app.inject({ method: 'POST', url: `/api/orders/${id}/status`, headers: bearer(token), payload: { status } });

const paymentStatus = async (id: string) =>
  (await pool.query<{ s: string }>('SELECT payment_status AS s FROM orders WHERE id = $1', [id])).rows[0]!.s;

const eventCount = async (orderId: string) =>
  (await pool.query<{ n: number }>('SELECT count(*) AS n FROM payment_events WHERE order_id = $1', [orderId])).rows[0]!.n;

describe('POST /api/payments/webhook', () => {
  it('unlocks acceptance once payment succeeds', async () => {
    const id = await newOrder();
    const restaurant = actors.restaurants[0]!.token;
    expect((await setStatus(id, restaurant, 'ACCEPTED')).json().error.code).toBe('PAYMENT_REQUIRED');

    const res = await postWebhook(app, paymentEvent(`evt-${id}`, id, TOTAL));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true, outcome: 'paid' });

    expect((await setStatus(id, restaurant, 'ACCEPTED')).json()).toMatchObject({
      status: 'ACCEPTED',
      payment_status: 'PAID',
    });
  });

  it('rejects forged, tampered, unsigned and stale requests without touching the order', async () => {
    const id = await newOrder();
    const body = JSON.stringify(paymentEvent(`evt-${id}`, id, TOTAL));
    const stale = signPayload(WEBHOOK_SECRET, body, Math.floor(Date.now() / 1000) - 3600);

    for (const [signature, code] of [
      [signPayload('whsec_wrong', body), 'INVALID_SIGNATURE'],
      [signPayload(WEBHOOK_SECRET, body.replace('198.99', '1')), 'INVALID_SIGNATURE'],
      ['', 'INVALID_SIGNATURE'],
      ['nonsense', 'INVALID_SIGNATURE'],
      [stale, 'SIGNATURE_EXPIRED'],
    ] as const) {
      const res = await postWebhook(app, body, signature);
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe(code);
    }
    const unsigned = await app.inject({ method: 'POST', url: '/api/payments/webhook' });
    expect(unsigned.statusCode).toBe(401);
    expect(await paymentStatus(id)).toBe('PENDING');
    expect(await eventCount(id)).toBe(0);
  });

  it('verifies the raw bytes, not a re-serialized body', async () => {
    const id = await newOrder();
    const spaced = JSON.stringify(paymentEvent(`evt-${id}`, id, TOTAL), null, 4);
    expect((await postWebhook(app, spaced)).json().outcome).toBe('paid');
  });

  it('applies an event once when 20 copies arrive together', async () => {
    const id = await newOrder();
    const event = paymentEvent(`evt-${id}`, id, TOTAL);
    const responses = await Promise.all(Array.from({ length: 20 }, () => postWebhook(app, event)));
    expect(responses.map((r) => r.statusCode)).toEqual(Array(20).fill(200));
    const outcomes = responses.map((r) => r.json().outcome);
    expect(outcomes.filter((o) => o === 'paid')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'duplicate')).toHaveLength(19);
    expect(await eventCount(id)).toBe(1);
  });

  it('cannot use an already processed event id to pay for another order', async () => {
    const [a, b] = [await newOrder(), await newOrder()];
    await postWebhook(app, paymentEvent(`evt-${a}`, a, TOTAL));
    expect((await postWebhook(app, paymentEvent(`evt-${a}`, b, TOTAL))).json().outcome).toBe('duplicate');
    expect(await paymentStatus(b)).toBe('PENDING');
  });

  it('refuses a wrong amount, and still accepts a corrected retry', async () => {
    const id = await newOrder();
    const wrong = await postWebhook(app, paymentEvent(`evt-${id}`, id, 1));
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json().error.code).toBe('AMOUNT_MISMATCH');
    expect(await paymentStatus(id)).toBe('PENDING');
    expect((await postWebhook(app, paymentEvent(`evt-${id}`, id, TOTAL))).json().outcome).toBe('paid');
  });

  it('reports second payments and payments for cancelled orders', async () => {
    const paid = await newOrder();
    await postWebhook(app, paymentEvent(`evt-${paid}-1`, paid, TOTAL));
    expect((await postWebhook(app, paymentEvent(`evt-${paid}-2`, paid, TOTAL))).json().outcome).toBe('already_paid');

    const cancelled = await newOrder();
    await setStatus(cancelled, actors.customers[0]!.token, 'CANCELLED');
    const res = await postWebhook(app, paymentEvent(`evt-${cancelled}`, cancelled, TOTAL));
    expect(res.json().outcome).toBe('paid_after_cancellation');
    expect((await setStatus(cancelled, actors.restaurants[0]!.token, 'ACCEPTED')).statusCode).toBe(409);
  });

  it('handles unknown orders, other event types and malformed bodies', async () => {
    expect((await postWebhook(app, paymentEvent('evt-x', randomUUID(), 10))).statusCode).toBe(404);
    expect((await postWebhook(app, { id: 'evt-y', type: 'payment.failed', data: {} })).json().outcome).toBe('ignored');
    expect((await postWebhook(app, '{oops')).statusCode).toBe(400);
    const invalid = await postWebhook(app, { id: 'evt-z', type: 'payment.succeeded', data: { order_id: 'nope' } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.details.map((d: { path: string }) => d.path)).toContain('body.data.order_id');
  });
});
