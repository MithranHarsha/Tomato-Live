import { randomUUID } from 'node:crypto';
import { withTransaction } from '../../lib/db.js';
import { randomPointNear, type Point } from '../../lib/geo.js';

export interface ActorRequest {
  riders: number;
  restaurants: number;
  customers: number;
  near: Point;
  rider_capacity: number;
}

export interface CreatedActors {
  riders: { id: string; capacity: number }[];
  restaurants: { id: string; lat: number; lng: number }[];
  customers: { id: string; lat: number; lng: number }[];
}

// Restaurants sit practically at `near`, so callers can reason about which rider is
// nearest without being told where each restaurant is. Customers live further out.
const RESTAURANT_SPREAD_M = 50;
const CUSTOMER_SPREAD_M = 2_000;

/**
 * Creates test actors in bulk. IDs are generated here so each batch is a single
 * multi-row INSERT via unnest(), which keeps creation of hundreds of actors fast.
 * Riders get no position: like any rider, they are offline until their first ping.
 */
export async function createActors(req: ActorRequest): Promise<CreatedActors> {
  const tag = randomUUID().slice(0, 8);

  const riders = Array.from({ length: req.riders }, () => ({ id: randomUUID(), capacity: req.rider_capacity }));
  const restaurants = Array.from({ length: req.restaurants }, () => ({
    id: randomUUID(),
    ...randomPointNear(req.near, RESTAURANT_SPREAD_M),
  }));
  const customers = Array.from({ length: req.customers }, () => ({
    id: randomUUID(),
    ...randomPointNear(req.near, CUSTOMER_SPREAD_M),
  }));

  await withTransaction(async (client) => {
    const users = [
      ...riders.map((r, i) => [r.id, 'rider', `Eval Rider ${tag}-${i + 1}`]),
      ...restaurants.map((r, i) => [r.id, 'restaurant', `Eval Restaurant ${tag}-${i + 1}`]),
      ...customers.map((c, i) => [c.id, 'customer', `Eval Customer ${tag}-${i + 1}`]),
    ];
    if (users.length === 0) return;

    await client.query(
      `INSERT INTO users (id, role, name)
       SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[])`,
      [users.map((u) => u[0]), users.map((u) => u[1]), users.map((u) => u[2])],
    );

    if (riders.length) {
      await client.query(
        'INSERT INTO riders (id, capacity) SELECT * FROM unnest($1::uuid[], $2::int[])',
        [riders.map((r) => r.id), riders.map((r) => r.capacity)],
      );
    }
    if (restaurants.length) {
      await client.query(
        `INSERT INTO restaurants (id, name, lat, lng)
         SELECT id, 'Eval Restaurant ' || ord, lat, lng
         FROM unnest($1::uuid[], $2::float8[], $3::float8[]) WITH ORDINALITY AS t(id, lat, lng, ord)`,
        [restaurants.map((r) => r.id), restaurants.map((r) => r.lat), restaurants.map((r) => r.lng)],
      );
    }
    if (customers.length) {
      await client.query(
        `INSERT INTO customers (id, lat, lng)
         SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[])`,
        [customers.map((c) => c.id), customers.map((c) => c.lat), customers.map((c) => c.lng)],
      );
    }
  });

  return { riders, restaurants, customers };
}
