import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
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
  counts: {
    riders?: number;
    restaurants?: number;
    customers?: number;
    rider_capacity?: number;
    near?: { lat: number; lng: number };
  } = {},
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

export const CENTER = { lat: 12.9716, lng: 77.5946 };
/** A point roughly `km` kilometers north of the center, where test restaurants are. */
export const north = (km: number) => ({ lat: CENTER.lat + km / 111.32, lng: CENTER.lng });

export const setStatus = (app: FastifyInstance, orderId: string, token: string, status: string) =>
  app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, headers: bearer(token), payload: { status } });

export const ping = (app: FastifyInstance, rider: { id: string; token: string }, point: object) =>
  app.inject({ method: 'POST', url: `/api/riders/${rider.id}/location`, headers: bearer(rider.token), payload: point });

/** Takes an order through creation, payment and cooking using only the public API. */
export async function readyOrder(app: FastifyInstance, actors: EvalActors, dropoff?: object): Promise<string> {
  const restaurant = actors.restaurants[0]!;
  const { id, total } = (
    await postOrder(app, actors.customers[0]!.token, randomUUID(), {
      ...sampleOrder(restaurant.id),
      ...(dropoff ? { delivery_location: dropoff } : {}),
    })
  ).json();
  await postWebhook(app, paymentEvent(`evt-${id}`, id, total));
  await setStatus(app, id, restaurant.token, 'ACCEPTED');
  const ready = await setStatus(app, id, restaurant.token, 'READY');
  if (ready.statusCode !== 200) throw new Error(`could not ready order: ${ready.body}`);
  return id;
}

export async function listOffers(
  app: FastifyInstance,
  rider: { id: string; token: string },
): Promise<{ offer_id: string; order_id: string }[]> {
  const res = await app.inject({ method: 'GET', url: `/api/riders/${rider.id}/offers`, headers: bearer(rider.token) });
  return res.json().offers;
}

export const answerOffer = (
  app: FastifyInstance,
  rider: { id: string; token: string },
  offerId: string,
  answer: 'accept' | 'reject' = 'accept',
) =>
  app.inject({
    method: 'POST',
    url: `/api/riders/${rider.id}/offers/${offerId}/${answer}`,
    headers: bearer(rider.token),
  });
