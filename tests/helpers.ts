import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { signPayload } from '../src/modules/payments/signature.js';

export async function createTestApp(): Promise<FastifyInstance> {
  const app = await buildApp();
  await app.ready();
  return app;
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export interface EvalActors {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string }[];
  customers: { id: string; token: string }[];
}

export async function createActors(
  app: FastifyInstance,
  counts: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number } = {},
): Promise<EvalActors> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { riders: 0, restaurants: 0, customers: 0, near: { lat: 12.9716, lng: 77.5946 }, ...counts },
  });
  if (res.statusCode !== 200) throw new Error(`eval actors failed: ${res.statusCode} ${res.body}`);
  return res.json();
}

export const sampleOrder = (restaurantId: string) => ({
  restaurant_id: restaurantId,
  items: [
    { name: 'Masala Dosa', quantity: 2, price: 89.5 },
    { name: 'Filter Coffee', quantity: 1, price: 19.99 },
  ],
});

export function postOrder(app: FastifyInstance, token: string, key: string, payload: object) {
  return app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...bearer(token), 'idempotency-key': key },
    payload,
  });
}

export const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

export const paymentEvent = (id: string, orderId: string, amount: number) => ({
  id,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount },
});

export function postWebhook(app: FastifyInstance, event: object | string, signature?: string) {
  const payload = typeof event === 'string' ? event : JSON.stringify(event);
  return app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: { 'content-type': 'application/json', 'x-signature': signature ?? signPayload(WEBHOOK_SECRET, payload) },
    payload,
  });
}
