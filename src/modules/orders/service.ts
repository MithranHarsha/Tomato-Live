import { createHash } from 'node:crypto';
import { query, withTransaction } from '../../lib/db.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import type { Point } from '../../lib/geo.js';
import { toMinor } from '../../lib/money.js';
import { findOrderByKey, insertEvent, type OrderRow } from './repository.js';
import type { CreateOrderInput } from './schemas.js';

// Validation emits fields in schema order, so equal requests always hash equally.
const hashRequest = (input: CreateOrderInput) => createHash('sha256').update(JSON.stringify(input)).digest('hex');

function assertSameRequest(existing: OrderRow, hash: string): void {
  if (existing.request_hash !== hash) {
    throw unprocessable('This Idempotency-Key was already used for a different order', 'IDEMPOTENCY_KEY_REUSED');
  }
}

async function resolveDeliveryLocation(customerId: string, requested?: Point): Promise<Point> {
  const { rows } = await query<{ lat: number | null; lng: number | null }>(
    'SELECT lat, lng FROM customers WHERE id = $1',
    [customerId],
  );
  const customer = rows[0];
  if (!customer) throw notFound('Customer account no longer exists', 'CUSTOMER_NOT_FOUND');
  if (requested) return requested;
  if (customer.lat === null || customer.lng === null) {
    throw unprocessable('delivery_location is required: no saved location', 'DELIVERY_LOCATION_REQUIRED');
  }
  return { lat: customer.lat, lng: customer.lng };
}

/**
 * Creates an order at most once per (customer, key). A retry returns the original
 * order. When identical requests race, the unique index lets one insert through;
 * the others wait for it to commit, insert nothing, and return its order.
 */
export async function createOrder(
  customerId: string,
  key: string,
  input: CreateOrderInput,
): Promise<{ order: OrderRow; replayed: boolean }> {
  const hash = hashRequest(input);

  // Checked first so a retry still succeeds if the restaurant has since closed.
  const existing = await findOrderByKey(customerId, key);
  if (existing) {
    assertSameRequest(existing, hash);
    return { order: existing, replayed: true };
  }

  const location = await resolveDeliveryLocation(customerId, input.delivery_location);
  const { rows } = await query<{ is_open: boolean }>('SELECT is_open FROM restaurants WHERE id = $1', [
    input.restaurant_id,
  ]);
  if (!rows[0]) throw notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
  if (!rows[0].is_open) throw conflict('Restaurant is not accepting orders', 'RESTAURANT_CLOSED');

  const items = input.items.map((i) => ({ ...i, priceMinor: toMinor(i.price) }));
  const totalMinor = items.reduce((sum, i) => sum + i.priceMinor * i.quantity, 0);

  const created = await withTransaction(async (client) => {
    const inserted = await query<OrderRow>(
      `INSERT INTO orders
         (customer_id, restaurant_id, total_minor, delivery_lat, delivery_lng, notes, idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [customerId, input.restaurant_id, totalMinor, location.lat, location.lng, input.notes ?? null, key, hash],
      client,
    );
    const order = inserted.rows[0];
    if (!order) return null;

    await query(
      `INSERT INTO order_items (order_id, position, name, quantity, unit_price_minor)
       SELECT $1, ord, name, quantity, price
       FROM unnest($2::text[], $3::int[], $4::bigint[]) WITH ORDINALITY AS t(name, quantity, price, ord)`,
      [order.id, items.map((i) => i.name), items.map((i) => i.quantity), items.map((i) => i.priceMinor)],
      client,
    );
    await insertEvent(client, {
      orderId: order.id,
      from: null,
      to: 'PLACED',
      actorId: customerId,
      actorRole: 'customer',
    });
    return order;
  });
  if (created) return { order: created, replayed: false };

  const winner = await findOrderByKey(customerId, key);
  if (!winner) throw conflict('Order creation is in progress, retry shortly', 'IDEMPOTENCY_CONFLICT');
  assertSameRequest(winner, hash);
  return { order: winner, replayed: true };
}
