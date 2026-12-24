import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { query } from '../src/lib/db.js';
import { Subscriber } from '../src/lib/pubsub.js';
import { redis } from '../src/lib/redis.js';
import { dispatchOrder } from '../src/modules/dispatch/engine.js';
import { riderChannel } from '../src/modules/tracking/events.js';
import { openTrackingStream } from '../src/modules/tracking/stream.js';
import {
  answerOffer,
  bearer,
  createActors,
  createTestApp,
  listOffers,
  north,
  paymentEvent,
  ping,
  postOrder,
  postWebhook,
  readyOrder,
  sampleOrder,
  setStatus,
  type EvalActors,
} from './helpers.js';

interface TrackingEvent {
  type: string;
  order_id: string;
  status: string;
  payment_status: string;
  rider: { id: string; online: boolean; location: { lat: number; lng: number } | null } | null;
  eta_seconds: number | null;
  eta_at: string | null;
}

let app: FastifyInstance;
let base: string;
const clients: AbortController[] = [];

beforeAll(async () => {
  app = await createTestApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const client of clients.splice(0)) client.abort();
  await redis.del('riders:geo', 'riders:seen');
});
afterAll(async () => {
  const closing = app.close();
  // fetch may have opened a spare connection it never used, which close() would wait for.
  app.server.closeAllConnections();
  await closing;
});

/** Connects over real HTTP and collects events as they arrive. */
async function track(orderId: string, token: string, { viaQuery = false, headers = {} } = {}) {
  const client = new AbortController();
  clients.push(client);
  const res = await fetch(`${base}/api/orders/${orderId}/track${viaQuery ? `?token=${token}` : ''}`, {
    headers: viaQuery ? headers : { ...bearer(token), ...headers },
    signal: client.signal,
  });
  const events: TrackingEvent[] = [];
  let ended = false;
  if (res.ok && res.body) {
    void (async () => {
      let buffer = '';
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
        const blocks = (buffer + chunk).split('\n\n');
        buffer = blocks.pop()!;
        for (const block of blocks) events.push(JSON.parse(/^data: (.*)$/m.exec(block)![1]!));
      }
      ended = true;
    })().catch(() => undefined);
  }
  return { res, events, ended: () => ended, client, statuses: () => [...new Set(events.map((e) => e.status))] };
}

const setup = () => createActors(app, { riders: 1, restaurants: 1, customers: 2 });

async function placeOrder(actors: EvalActors) {
  const res = await postOrder(app, actors.customers[0]!.token, randomUUID(), sampleOrder(actors.restaurants[0]!.id));
  return res.json() as { id: string; total: number };
}

/** An order whose rider has accepted and is `km` north of the restaurant. */
async function assignedOrder(actors: EvalActors, km = 1) {
  const rider = actors.riders[0]!;
  await ping(app, rider, north(km));
  const id = await readyOrder(app, actors);
  await dispatchOrder(id);
  const [offer] = await listOffers(app, rider);
  await answerOffer(app, rider, offer!.offer_id);
  return id;
}

describe('live tracking', () => {
  it('follows an order from placement to delivery, then closes', async () => {
    const actors = await setup();
    const [customer, restaurant, rider] = [actors.customers[0]!, actors.restaurants[0]!, actors.riders[0]!];
    const { id, total } = await placeOrder(actors);
    const stream = await track(id, customer.token);
    const last = () => stream.events.at(-1)!;

    expect(stream.res.headers.get('content-type')).toContain('text/event-stream');
    await vi.waitFor(() => expect(last()).toMatchObject({ type: 'snapshot', status: 'PLACED', eta_seconds: null }));

    await postWebhook(app, paymentEvent(`evt-${id}`, id, total));
    await vi.waitFor(() => expect(last()).toMatchObject({ type: 'status', payment_status: 'PAID' }));

    await ping(app, rider, north(2));
    await setStatus(app, id, restaurant.token, 'ACCEPTED');
    await setStatus(app, id, restaurant.token, 'READY');
    await dispatchOrder(id);
    const [offer] = await listOffers(app, rider);
    await answerOffer(app, rider, offer!.offer_id);
    await vi.waitFor(() => expect(last().rider).toMatchObject({ id: rider.id, online: true }));
    expect(last().rider!.location!.lat).toBeCloseTo(north(2).lat, 3);

    const beforePickup = last().eta_seconds!;
    await ping(app, rider, north(0));
    await vi.waitFor(() => expect(last()).toMatchObject({ type: 'location', status: 'READY' }));
    expect(last().eta_seconds!).toBeLessThan(beforePickup);
    expect(Date.parse(last().eta_at!)).toBeGreaterThan(Date.now());

    await setStatus(app, id, rider.token, 'PICKED_UP');
    await setStatus(app, id, rider.token, 'DELIVERED');
    await vi.waitFor(() => expect(stream.ended()).toBe(true));
    expect(stream.statuses()).toEqual(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']);
    expect(last()).toMatchObject({ status: 'DELIVERED', rider: null, eta_seconds: null });
  });

  it('counts the ETA down to zero as the rider approaches the customer', async () => {
    const actors = await setup();
    const id = await assignedOrder(actors, 0);
    const rider = actors.riders[0]!;
    await setStatus(app, id, rider.token, 'PICKED_UP');
    const order = (
      await app.inject({ method: 'GET', url: `/api/orders/${id}`, headers: bearer(actors.customers[0]!.token) })
    ).json();
    const door = order.delivery_location;
    const start = north(0);

    const stream = await track(id, actors.customers[0]!.token);
    await vi.waitFor(() => expect(stream.events).toHaveLength(1));
    for (const part of [0.25, 0.5, 0.75, 1]) {
      const at = { lat: start.lat + (door.lat - start.lat) * part, lng: start.lng + (door.lng - start.lng) * part };
      await ping(app, rider, at);
    }
    await vi.waitFor(() => expect(stream.events).toHaveLength(5));
    const etas = stream.events.map((e) => e.eta_seconds!);
    expect(etas).toEqual([...etas].sort((a, b) => b - a));
    expect(etas[0]).toBeGreaterThan(etas[4]!);
    expect(etas[4]).toBeLessThanOrEqual(1);
  });

  it('shows a rider only to customers of the orders they carry', async () => {
    const actors = await setup();
    const id = await assignedOrder(actors);
    const other = await setup();
    const { id: otherId } = await placeOrder(other);

    const mine = await track(id, actors.customers[0]!.token);
    const theirs = await track(otherId, other.customers[0]!.token);
    await vi.waitFor(() => expect(theirs.events).toHaveLength(1));
    await ping(app, actors.riders[0]!, north(0.5));
    await vi.waitFor(() => expect(mine.events.at(-1)!.type).toBe('location'));
    expect(theirs.events).toHaveLength(1);

    // The rider keeps riding after the delivery, but is no longer the customer's business.
    await setStatus(app, id, actors.riders[0]!.token, 'PICKED_UP');
    await setStatus(app, id, actors.riders[0]!.token, 'DELIVERED');
    await ping(app, actors.riders[0]!, north(0.7));
    const after = await track(id, actors.customers[0]!.token);
    await vi.waitFor(() => expect(after.ended()).toBe(true));
    expect(after.events).toMatchObject([{ status: 'DELIVERED', rider: null }]);
  });

  it('ends on cancellation and tells reconnecting clients to stop', async () => {
    const actors = await setup();
    const { id } = await placeOrder(actors);
    const token = actors.customers[0]!.token;
    const stream = await track(id, token);
    await setStatus(app, id, token, 'CANCELLED');
    await vi.waitFor(() => expect(stream.ended()).toBe(true));
    expect(stream.events.at(-1)!.status).toBe('CANCELLED');

    expect((await track(id, token, { headers: { 'last-event-id': 'CANCELLED' } })).res.status).toBe(204);
    // A client that dropped off earlier still learns how it ended.
    const missed = await track(id, token, { headers: { 'last-event-id': 'PLACED' } });
    await vi.waitFor(() => expect(missed.events.at(-1)?.status).toBe('CANCELLED'));
  });

  it('rejects strangers, missing tokens and unknown orders with normal errors', async () => {
    const actors = await setup();
    const { id } = await placeOrder(actors);
    const stranger = await track(id, actors.customers[1]!.token);
    expect(stranger.res.status).toBe(403);
    expect(await stranger.res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect((await fetch(`${base}/api/orders/${id}/track`)).status).toBe(401);
    expect((await track(randomUUID(), actors.customers[0]!.token)).res.status).toBe(404);
  });

  it('accepts a token in the URL for tracking only', async () => {
    const actors = await setup();
    const { id } = await placeOrder(actors);
    const token = actors.customers[0]!.token;
    const stream = await track(id, token, { viaQuery: true });
    await vi.waitFor(() => expect(stream.events).toHaveLength(1));
    expect((await fetch(`${base}/api/orders/${id}?token=${token}`)).status).toBe(401);
  });

  it('stops listening for a client that disconnects', async () => {
    const actors = await setup();
    const id = await assignedOrder(actors);
    const channel = riderChannel(actors.riders[0]!.id);
    const listeners = async () => Number((await redis.pubsub('NUMSUB', channel))[1]);

    const stream = await track(id, actors.customers[0]!.token);
    await vi.waitFor(() => expect(stream.events).toHaveLength(1));
    expect(await listeners()).toBe(1);
    stream.client.abort();
    await vi.waitFor(async () => expect(await listeners()).toBe(0));
  });

  it('recovers changes whose notice was lost', async () => {
    const actors = await setup();
    const { id } = await placeOrder(actors);
    const subscriber = new Subscriber();
    const { stream } = await openTrackingStream(subscriber, id, { resyncMs: 50 });
    let text = '';
    stream.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));

    // Written straight to the database, so nothing is published.
    await query(`UPDATE orders SET status = 'CANCELLED' WHERE id = $1`, [id]);
    await query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_role) VALUES ($1, 'PLACED', 'CANCELLED', 'system')`,
      [id],
    );
    await vi.waitFor(() => expect(text).toContain('event: status\nid: CANCELLED'));
    await vi.waitFor(() => expect(stream.destroyed).toBe(true));
    await subscriber.close();
  });

  it('does not hold up shutdown', async () => {
    const own = await createTestApp();
    await own.listen({ port: 0, host: '127.0.0.1' });
    const actors = await setup();
    const { id } = await placeOrder(actors);
    const port = (own.server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/orders/${id}/track`, {
      headers: bearer(actors.customers[0]!.token),
    });
    const body = res.text();
    await own.close();
    expect(await body).toContain('event: snapshot');
  });
});
