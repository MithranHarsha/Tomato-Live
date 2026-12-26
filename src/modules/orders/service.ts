import { createHash } from 'node:crypto';
import { query, withTransaction } from '../../lib/db.js';
import { conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import type { Point } from '../../lib/geo.js';
import { toMinor } from '../../lib/money.js';
import type { AuthUser } from '../auth/types.js';
import { publishOrderChanged, publishRouteChanged } from '../tracking/events.js';
import { findOrder, findOrderByKey, lockOrder, type OrderRow } from './repository.js';
import type { CreateOrderInput } from './schemas.js';
import { assertTransition, isTerminal, type OrderStatus } from './state-machine.js';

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

  // One statement, so the order, its items and its first event are saved together or not at all.
  const inserted = await query<OrderRow>(
    `WITH placed AS (
       INSERT INTO orders
         (customer_id, restaurant_id, total_minor, delivery_lat, delivery_lng, notes, idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *
     ), items AS (
       INSERT INTO order_items (order_id, position, name, quantity, unit_price_minor)
       SELECT placed.id, t.ord, t.name, t.quantity, t.price
       FROM placed, unnest($9::text[], $10::int[], $11::bigint[]) WITH ORDINALITY AS t(name, quantity, price, ord)
     ), event AS (
       INSERT INTO order_events (order_id, to_status, actor_id, actor_role)
       SELECT id, status, customer_id, 'customer' FROM placed
     )
     SELECT * FROM placed`,
    [
      customerId,
      input.restaurant_id,
      totalMinor,
      location.lat,
      location.lng,
      input.notes ?? null,
      key,
      hash,
      items.map((i) => i.name),
      items.map((i) => i.quantity),
      items.map((i) => i.priceMinor),
    ],
  );
  const created = inserted.rows[0];
  if (created) return { order: created, replayed: false };

  const winner = await findOrderByKey(customerId, key);
  if (!winner) throw conflict('Order creation is in progress, retry shortly', 'IDEMPOTENCY_CONFLICT');
  assertSameRequest(winner, hash);
  return { order: winner, replayed: true };
}

/** Orders are visible to their customer, restaurant and assigned rider, plus admins. */
export function assertParticipant(order: OrderRow, user: AuthUser): void {
  const isParticipant =
    user.role === 'admin' || [order.customer_id, order.restaurant_id, order.rider_id].includes(user.sub);
  if (!isParticipant) throw forbidden('You are not part of this order');
}

export async function getOrderFor(user: AuthUser, id: string): Promise<OrderRow> {
  const order = await findOrder(id);
  if (!order) throw notFound('Order not found', 'ORDER_NOT_FOUND');
  assertParticipant(order, user);
  return order;
}

/**
 * Moves an order to a new status. The row stays locked from check to write, so of
 * several racing requests only the first sees the old status; the rest are illegal.
 *
 * Lock order is always order row, then rider row, to avoid deadlocks.
 */
export async function changeStatus(
  user: AuthUser,
  id: string,
  to: OrderStatus,
  reason?: string,
): Promise<OrderRow> {
  const changed = await withTransaction(async (client) => {
    const order = await lockOrder(id, client);
    if (!order) throw notFound('Order not found', 'ORDER_NOT_FOUND');
    assertParticipant(order, user);
    assertTransition(order.status, to, user.role);

    if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw conflict('Order cannot be accepted until payment succeeds', 'PAYMENT_REQUIRED');
    }
    if (to === 'PICKED_UP' && !order.rider_id) {
      throw conflict('Order has no assigned rider yet', 'NO_RIDER_ASSIGNED');
    }

    const { rows } = await query<OrderRow>(
      `WITH event AS (
         INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, reason)
         VALUES ($1, $3, $2, $4, $5, $6)
       )
       UPDATE orders SET status = $2, updated_at = now() WHERE id = $1 RETURNING *`,
      [id, to, order.status, user.sub, user.role, reason ?? null],
      client,
    );
    if (to === 'CANCELLED') {
      await query(`UPDATE offers SET status = 'WITHDRAWN' WHERE order_id = $1 AND status = 'PENDING'`, [id], client);
    }
    if (isTerminal(to) && order.rider_id) {
      await query('UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1', [order.rider_id], client);
    }
    return rows[0]!;
  });
  publishOrderChanged(id);
  if (changed.rider_id) publishRouteChanged(changed.rider_id);
  return changed;
}
