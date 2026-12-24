import { query } from '../../lib/db.js';
import type { Point } from '../../lib/geo.js';
import type { OrderStatus } from '../orders/state-machine.js';

/** When each step of an order happened. Steps not reached yet are null. */
export interface Timeline {
  id: string;
  status: OrderStatus;
  riderId: string | null;
  placedAt: Date;
  paidAt: Date | null;
  acceptedAt: Date | null;
  readyAt: Date | null;
  assignedAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  cancelReason: string | null;
  /** Offers riders turned down or let expire. */
  missedOffers: number;
  /** How far the assigned rider was from the restaurant when offered the order. */
  approachM: number | null;
  restaurant: Point;
  dropoff: Point;
}

type Row = Omit<Timeline, 'restaurant' | 'dropoff'> & Record<'rlat' | 'rlng' | 'dlat' | 'dlng', number>;

async function load(where: string, params: unknown[]): Promise<Timeline[]> {
  const { rows } = await query<Row>(
    `SELECT o.id, o.status, o.rider_id AS "riderId", o.created_at AS "placedAt",
            p.paid_at AS "paidAt", e.*, f.*,
            r.lat AS rlat, r.lng AS rlng, o.delivery_lat AS dlat, o.delivery_lng AS dlng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     CROSS JOIN LATERAL (SELECT min(received_at) AS paid_at FROM payment_events WHERE order_id = o.id) p
     CROSS JOIN LATERAL (
       SELECT max(created_at) FILTER (WHERE to_status = 'ACCEPTED') AS "acceptedAt",
              max(created_at) FILTER (WHERE to_status = 'READY') AS "readyAt",
              max(created_at) FILTER (WHERE to_status = 'PICKED_UP') AS "pickedUpAt",
              max(created_at) FILTER (WHERE to_status = 'DELIVERED') AS "deliveredAt",
              max(reason) FILTER (WHERE to_status = 'CANCELLED') AS "cancelReason"
       FROM order_events WHERE order_id = o.id
     ) e
     CROSS JOIN LATERAL (
       SELECT max(responded_at) FILTER (WHERE status = 'ACCEPTED') AS "assignedAt",
              max(distance_m) FILTER (WHERE status = 'ACCEPTED') AS "approachM",
              count(*) FILTER (WHERE status IN ('REJECTED', 'EXPIRED')) AS "missedOffers"
       FROM offers WHERE order_id = o.id
     ) f
     WHERE ${where}`,
    params,
  );
  return rows.map(({ rlat, rlng, dlat, dlng, ...row }) => ({
    ...row,
    restaurant: { lat: rlat, lng: rlng },
    dropoff: { lat: dlat, lng: dlng },
  }));
}

export async function loadTimeline(orderId: string): Promise<Timeline | null> {
  return (await load('o.id = $1', [orderId]))[0] ?? null;
}

/** Orders still in progress, plus those delivered within the last `hours`. */
export function loadRecentTimelines(hours: number): Promise<Timeline[]> {
  return load(
    `o.status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP')
     OR (o.status = 'DELIVERED' AND o.updated_at > now() - $1 * interval '1 hour')`,
    [hours],
  );
}
