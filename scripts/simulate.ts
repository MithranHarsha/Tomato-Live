/**
 * Simulates a busy city through the public API: riders move, ping, answer offers and
 * deliver while customers order and follow along. Afterwards it checks that no order
 * went to two riders and nobody carried too much, and exits with 1 if one did.
 *
 * Usage: npm run simulate -- [--orders 200] [--riders 100] [--window 40] [--speed 40] [--url http://...]
 *   --window  seconds over which the orders are placed
 *   --speed   how many times faster than real life riders travel
 *
 * The server needs EVAL_HOOKS_ENABLED=true and the same PAYMENT_WEBHOOK_SECRET.
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { env } from '../src/config/env.js';
import { haversineMeters, randomPointNear, type Point } from '../src/lib/geo.js';
import { rideSeconds } from '../src/lib/travel.js';
import { signPayload } from '../src/modules/payments/signature.js';

const { values } = parseArgs({
  options: {
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    window: { type: 'string', default: '40' },
    speed: { type: 'string', default: '40' },
    timeout: { type: 'string', default: '240' },
    url: { type: 'string', default: process.env.BASE_URL ?? `http://localhost:${env.PORT}` },
  },
});
const ORDERS = Number(values.orders);
const RIDERS = Number(values.riders);
const WINDOW_MS = Number(values.window) * 1000;
const SPEED = Number(values.speed);
const DEADLINE = Date.now() + Number(values.timeout) * 1000;
const BASE = values.url.replace(/\/$/, '');

const CITY: Point = { lat: 12.9716, lng: 77.5946 };
const AREAS = 5;
const PING_MS = 5_000;
const POLL_MS = 1_000;
const TRACKED = 20;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const problems: string[] = [];
let serverErrors = 0;
let connectionRetries = 0;

/** Retries only when no connection was opened, since such a request cannot have been processed. */
async function connect(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      const code = ((err as Error).cause as { code?: string } | undefined)?.code;
      if (code !== 'UND_ERR_CONNECT_TIMEOUT' || attempt === 3) throw err;
      connectionRetries++;
    }
  }
}

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await connect(BASE + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as any;
  if (res.status >= 500) serverErrors++;
  return { status: res.status, json };
}

async function must(...args: Parameters<typeof call>) {
  const res = await call(...args);
  if (res.status >= 300) throw new Error(`${args[0]} ${args[1]} returned ${res.status}: ${JSON.stringify(res.json)}`);
  return res.json;
}

interface Order {
  id: string;
  customer: string;
  restaurant: string;
  readyAt: number;
  offered: boolean;
  acceptedBy: string[];
  delivered: boolean;
}

interface Rider {
  id: string;
  token: string;
  capacity: number;
  at: Point;
  carrying: Set<string>;
  ignored: Set<string>;
  /** Planned stops, or null when they need fetching again. */
  route: { order_id: string; type: 'pickup' | 'dropoff'; location: Point }[] | null;
}

const orders = new Map<string, Order>();
const offerWaits: number[] = [];
const stats = { batched: 0, rejected: 0, ignored: 0, refused: 0, pings: 0, maxLoad: 0, trackingEvents: 0 };
let running = true;

/** Actors spread over a few neighbourhoods, each with its own restaurants. */
async function createCity() {
  const areas = Array.from({ length: AREAS }, () => randomPointNear(CITY, 2_000));
  const share = (total: number, i: number) => Math.floor(total / AREAS) + (i < total % AREAS ? 1 : 0);
  const created = await Promise.all(
    areas.map(async (near, i) => ({
      near,
      actors: await must('POST', '/api/eval/actors', undefined, {
        riders: share(RIDERS, i),
        restaurants: 2,
        customers: 10,
        near,
        rider_capacity: 2,
      }),
    })),
  );
  return {
    areas: created.map(({ near, actors }) => ({ near, restaurants: actors.restaurants, customers: actors.customers })),
    riders: created.flatMap(({ near, actors }) =>
      actors.riders.map(
        (r: { id: string; token: string; capacity: number }): Rider => ({
          ...r,
          at: randomPointNear(near, 1_500),
          carrying: new Set(),
          ignored: new Set(),
          route: null,
        }),
      ),
    ),
  };
}

type Area = Awaited<ReturnType<typeof createCity>>['areas'][number];

const pick = <T>(list: T[]): T => list[Math.floor(Math.random() * list.length)]!;

async function placeOrder(area: Area, track: boolean): Promise<void> {
  const customer = pick(area.customers) as { token: string };
  const restaurant = pick(area.restaurants) as { id: string; token: string };
  const placed = await must(
    'POST',
    '/api/orders',
    customer.token,
    {
      restaurant_id: restaurant.id,
      items: [{ name: 'Thali', quantity: 1 + Math.floor(Math.random() * 3), price: 149.5 }],
      delivery_location: randomPointNear(area.near, 2_500),
    },
    { 'idempotency-key': randomUUID() },
  );
  const order: Order = {
    id: placed.id,
    customer: customer.token,
    restaurant: restaurant.token,
    readyAt: 0,
    offered: false,
    acceptedBy: [],
    delivered: false,
  };
  orders.set(order.id, order);
  if (track) void follow(order);

  const event = JSON.stringify({
    id: `evt_${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: placed.total },
  });
  await must('POST', '/api/payments/webhook', undefined, event, {
    'content-type': 'application/json',
    'x-signature': signPayload(env.PAYMENT_WEBHOOK_SECRET, event),
  });
  await must('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'ACCEPTED' });
  await sleep(500 + Math.random() * 1_500);
  order.readyAt = Date.now();
  await must('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'READY' });
}

/** Watches an order the way a customer's app would. */
async function follow(order: Order): Promise<void> {
  const res = await fetch(`${BASE}/api/orders/${order.id}/track`, {
    headers: { authorization: `Bearer ${order.customer}` },
  });
  if (!res.ok || !res.body) return void problems.push(`tracking ${order.id} returned ${res.status}`);
  let text = '';
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) text += chunk;
  stats.trackingEvents += text.split('\n\n').length - 1;
  if (running && !text.includes('"status":"DELIVERED"')) problems.push(`tracking ${order.id} ended before delivery`);
}

async function answerOffers(rider: Rider): Promise<void> {
  const { status, json } = await call('GET', `/api/riders/${rider.id}/offers`, rider.token);
  if (status !== 200) return;
  for (const { offer_id, order_id, batched } of json.offers) {
    const order = orders.get(order_id);
    if (order && !order.offered) {
      order.offered = true;
      offerWaits.push(Date.now() - order.readyAt);
    }
    if (rider.ignored.has(offer_id)) continue;

    const mood = Math.random();
    // Orders from outside this run are turned down as well.
    if (!order || mood < 0.05) {
      if (order) stats.rejected++;
      await call('POST', `/api/riders/${rider.id}/offers/${offer_id}/reject`, rider.token);
      continue;
    }
    if (mood < 0.08) {
      stats.ignored++;
      rider.ignored.add(offer_id);
      continue;
    }
    // Some riders tap twice.
    const taps = Array.from({ length: mood > 0.8 ? 2 : 1 }, () =>
      call('POST', `/api/riders/${rider.id}/offers/${offer_id}/accept`, rider.token),
    );
    for (const res of await Promise.all(taps)) {
      if (res.status !== 200) {
        stats.refused++;
        continue;
      }
      order.acceptedBy.push(rider.id);
      rider.carrying.add(order.id);
      rider.route = null;
      stats.maxLoad = Math.max(stats.maxLoad, rider.carrying.size);
      if (batched) stats.batched++;
      if (rider.carrying.size > rider.capacity) problems.push(`rider ${rider.id} carries ${rider.carrying.size} orders`);
    }
  }
}

async function ping(rider: Rider): Promise<void> {
  stats.pings++;
  await call('POST', `/api/riders/${rider.id}/location`, rider.token, rider.at);
}

/** Rides towards the next stop, and collects or hands over the food on arrival. */
async function ride(rider: Rider, seconds: number): Promise<void> {
  if (!rider.route) {
    const { status, json } = await call('GET', `/api/riders/${rider.id}/route`, rider.token);
    if (status === 200) rider.route = json.stops;
  }
  const stop = rider.route?.[0];
  if (!stop) return;

  const needed = rideSeconds(haversineMeters(rider.at, stop.location)) / SPEED;
  if (needed > seconds) {
    const part = seconds / needed;
    rider.at = {
      lat: rider.at.lat + (stop.location.lat - rider.at.lat) * part,
      lng: rider.at.lng + (stop.location.lng - rider.at.lng) * part,
    };
    return;
  }
  rider.at = stop.location;
  await ping(rider);
  const next = stop.type === 'pickup' ? 'PICKED_UP' : 'DELIVERED';
  const res = await call('POST', `/api/orders/${stop.order_id}/status`, rider.token, { status: next });
  if (res.status !== 200) problems.push(`${next} of ${stop.order_id} returned ${res.status}`);
  else rider.route!.shift();
  if (res.status === 200 && next === 'DELIVERED') {
    rider.carrying.delete(stop.order_id);
    orders.get(stop.order_id)!.delivered = true;
  }
}

async function runRider(rider: Rider): Promise<void> {
  await sleep(Math.random() * POLL_MS);
  let pinged = 0;
  let last = Date.now();
  while (running) {
    const now = Date.now();
    if (rider.carrying.size > 0) await ride(rider, (now - last) / 1000);
    last = now;
    if (now - pinged >= PING_MS) {
      pinged = now;
      await ping(rider);
    }
    await answerOffers(rider);
    await sleep(Math.max(0, POLL_MS - (Date.now() - now)));
  }
}

/** Checks the final state on the server, not just the replies riders saw. */
async function verify(): Promise<void> {
  for (const order of orders.values()) {
    if (order.acceptedBy.length > 1) problems.push(`order ${order.id} was accepted ${order.acceptedBy.length} times`);
    const { json } = await call('GET', `/api/orders/${order.id}`, order.customer);
    if (json.status !== 'DELIVERED') problems.push(`order ${order.id} ended as ${json.status}`);
    if (order.acceptedBy[0] !== undefined && json.rider_id !== order.acceptedBy[0]) {
      problems.push(`order ${order.id} belongs to ${json.rider_id}, but ${order.acceptedBy[0]} accepted it`);
    }
  }
}

const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;

console.log(`${RIDERS} riders and ${ORDERS} orders against ${BASE}`);
const started = Date.now();
const city = await createCity();
await Promise.all(city.riders.map(ping));
const riders = city.riders.map(runRider);

const placing = Array.from({ length: ORDERS }, async (_, i) => {
  await sleep((i / ORDERS) * WINDOW_MS);
  await placeOrder(city.areas[i % AREAS]!, i % Math.ceil(ORDERS / TRACKED) === 0);
}).map((p) => p.catch((err: Error) => problems.push(err.message)));

const deliveredCount = () => [...orders.values()].filter((o) => o.delivered).length;
const progress = setInterval(() => {
  const waiting = [...orders.values()].filter((o) => o.readyAt && o.acceptedBy.length === 0).length;
  console.log(
    `${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s  placed ${orders.size}  waiting ${waiting}  delivered ${deliveredCount()}`,
  );
}, 10_000);

await Promise.all(placing);
while (deliveredCount() < orders.size && Date.now() < DEADLINE) await sleep(250);
await sleep(500);
running = false;
clearInterval(progress);
await Promise.all(riders);
await verify();

offerWaits.sort((a, b) => a - b);
const doubles = [...orders.values()].filter((o) => o.acceptedBy.length > 1).length;
console.log(`
Finished in      ${Math.round((Date.now() - started) / 1000)}s
Delivered        ${deliveredCount()} of ${ORDERS}
Double assigned  ${doubles}
Highest load     ${stats.maxLoad} (capacity 2)
Batched orders   ${stats.batched}
Time to offer    ${percentile(offerWaits, 0.5)} ms median, ${percentile(offerWaits, 0.95)} ms p95 (riders poll every second)
Offers           ${stats.rejected} rejected, ${stats.ignored} left to expire, ${stats.refused} accepts refused
Location pings   ${stats.pings}
Tracking events  ${stats.trackingEvents} on ${TRACKED} followed orders
Server errors    ${serverErrors}
Connections      ${connectionRetries} retried`);

if (serverErrors > 0) problems.push(`${serverErrors} server errors`);
if (orders.size < ORDERS) problems.push(`only ${orders.size} orders could be placed`);
if (problems.length > 0) {
  console.error(`\n${problems.length} problems:\n${problems.slice(0, 20).join('\n')}`);
  process.exit(1);
}
console.log('\nAll checks passed');
process.exit(0);
