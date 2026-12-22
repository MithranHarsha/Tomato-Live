import { pool, query, type Queryable } from '../../lib/db.js';
import { fromMinor } from '../../lib/money.js';
import type { Role } from '../auth/types.js';
import type { OrderStatus } from './state-machine.js';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: 'PENDING' | 'PAID';
  total_minor: number;
  delivery_lat: number;
  delivery_lng: number;
  notes: string | null;
  request_hash: string;
  created_at: Date;
  updated_at: Date;
}

export async function findOrder(id: string, client: Queryable = pool): Promise<OrderRow | null> {
  const { rows } = await query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id], client);
  return rows[0] ?? null;
}

/** Locks the order row, so concurrent changes to one order run one at a time. */
export async function lockOrder(id: string, client: Queryable): Promise<OrderRow | null> {
  const { rows } = await query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id], client);
  return rows[0] ?? null;
}

export async function findOrderByKey(customerId: string, key: string): Promise<OrderRow | null> {
  const { rows } = await query<OrderRow>(
    'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
    [customerId, key],
  );
  return rows[0] ?? null;
}

export async function insertEvent(
  client: Queryable,
  event: {
    orderId: string;
    from: OrderStatus | null;
    to: OrderStatus;
    actorId: string | null;
    actorRole: Role | 'system';
    reason?: string;
  },
): Promise<void> {
  await query(
    `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, reason)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [event.orderId, event.from, event.to, event.actorId, event.actorRole, event.reason ?? null],
    client,
  );
}

/** Builds the public order JSON, including items and status history. */
export async function presentOrder(order: OrderRow) {
  const [items, events] = await Promise.all([
    query<{ name: string; quantity: number; unit_price_minor: number }>(
      'SELECT name, quantity, unit_price_minor FROM order_items WHERE order_id = $1 ORDER BY position',
      [order.id],
    ),
    query<{ to_status: OrderStatus; actor_role: string; reason: string | null; created_at: Date }>(
      'SELECT to_status, actor_role, reason, created_at FROM order_events WHERE order_id = $1 ORDER BY id',
      [order.id],
    ),
  ]);

  return {
    id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    total: fromMinor(order.total_minor),
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    items: items.rows.map((i) => ({ name: i.name, quantity: i.quantity, price: fromMinor(i.unit_price_minor) })),
    delivery_location: { lat: order.delivery_lat, lng: order.delivery_lng },
    notes: order.notes,
    history: events.rows.map((e) => ({
      status: e.to_status,
      by: e.actor_role,
      reason: e.reason,
      at: e.created_at.toISOString(),
    })),
    created_at: order.created_at.toISOString(),
    updated_at: order.updated_at.toISOString(),
  };
}
