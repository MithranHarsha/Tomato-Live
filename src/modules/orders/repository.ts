import { pool, query, type Queryable } from '../../lib/db.js';
import { fromMinor } from '../../lib/money.js';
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

/** Builds the public order JSON, including items and status history. */
export async function presentOrder(order: OrderRow) {
  const { rows } = await query<{
    items: { name: string; quantity: number; price_minor: number }[];
    events: { status: OrderStatus; by: string; reason: string | null; at: string }[];
  }>(
    `SELECT (SELECT json_agg(json_build_object('name', name, 'quantity', quantity, 'price_minor', unit_price_minor)
                             ORDER BY position)
             FROM order_items WHERE order_id = $1) AS items,
            (SELECT json_agg(json_build_object('status', to_status, 'by', actor_role, 'reason', reason, 'at', created_at)
                             ORDER BY id)
             FROM order_events WHERE order_id = $1) AS events`,
    [order.id],
  );
  const { items, events } = rows[0]!;

  return {
    id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    total: fromMinor(order.total_minor),
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    items: items.map((i) => ({ name: i.name, quantity: i.quantity, price: fromMinor(i.price_minor) })),
    delivery_location: { lat: order.delivery_lat, lng: order.delivery_lng },
    notes: order.notes,
    history: events.map((e) => ({ ...e, at: new Date(e.at).toISOString() })),
    created_at: order.created_at.toISOString(),
    updated_at: order.updated_at.toISOString(),
  };
}
