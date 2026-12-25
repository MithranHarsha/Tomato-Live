import { query } from '../../lib/db.js';
import { notFound } from '../../lib/errors.js';
import type { Point } from '../../lib/geo.js';
import { loadJobs } from '../dispatch/jobs.js';
import type { Job } from '../dispatch/route.js';
import { isTerminal, type OrderStatus } from '../orders/state-machine.js';
import { getLivePosition, OFFLINE_AFTER_MS } from '../riders/location-store.js';
import { estimateSeconds } from './eta.js';
import type { LocationMessage } from './events.js';

export interface TrackedOrder {
  id: string;
  status: OrderStatus;
  paymentStatus: 'PENDING' | 'PAID';
  riderId: string | null;
  acceptedAt: Date | null;
  restaurant: Point;
  dropoff: Point;
  /** Every status the order has been through, oldest first. */
  history: OrderStatus[];
  /** The rider's unfinished orders, this one included, since other stops affect the ETA. */
  jobs: Job[];
}

export async function loadTrackedOrder(id: string): Promise<TrackedOrder> {
  const { rows } = await query<{
    status: OrderStatus;
    payment_status: 'PENDING' | 'PAID';
    rider_id: string | null;
    accepted_at: Date | null;
    history: OrderStatus[];
    rlat: number;
    rlng: number;
    dlat: number;
    dlng: number;
  }>(
    `SELECT o.status, o.payment_status, o.rider_id, e.accepted_at, e.history,
            r.lat AS rlat, r.lng AS rlng, o.delivery_lat AS dlat, o.delivery_lng AS dlng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     CROSS JOIN LATERAL (
       SELECT array_agg(to_status ORDER BY id) AS history,
              max(created_at) FILTER (WHERE to_status = 'ACCEPTED') AS accepted_at
       FROM order_events WHERE order_id = o.id
     ) e
     WHERE o.id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw notFound('Order not found', 'ORDER_NOT_FOUND');
  const jobs = row.rider_id && !isTerminal(row.status) ? (await loadJobs([row.rider_id])).get(row.rider_id)! : [];
  return {
    id,
    status: row.status,
    paymentStatus: row.payment_status,
    riderId: row.rider_id,
    acceptedAt: row.accepted_at,
    restaurant: { lat: row.rlat, lng: row.rlng },
    dropoff: { lat: row.dlat, lng: row.dlng },
    history: row.history,
    jobs,
  };
}

/** The rider's live position, or the last one saved before they went offline. */
export async function loadRiderPosition(riderId: string): Promise<LocationMessage | null> {
  const live = await getLivePosition(riderId);
  if (live) return { lat: live.lat, lng: live.lng, at: live.seenAt.getTime() };

  const { rows } = await query<{ lat: number; lng: number; at: Date }>(
    `SELECT last_lat AS lat, last_lng AS lng, last_seen_at AS at
     FROM riders WHERE id = $1 AND last_lat IS NOT NULL AND last_lng IS NOT NULL AND last_seen_at IS NOT NULL`,
    [riderId],
  );
  return rows[0] ? { lat: rows[0].lat, lng: rows[0].lng, at: rows[0].at.getTime() } : null;
}

/** The JSON sent to clients. Once an order is finished its rider is no longer shown. */
export function presentTracking(order: TrackedOrder, position: LocationMessage | null, now = Date.now()) {
  const eta = estimateSeconds({ ...order, rider: position }, now);
  const showRider = order.riderId !== null && !isTerminal(order.status);
  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.paymentStatus,
    rider: showRider
      ? {
          id: order.riderId,
          online: position !== null && now - position.at < OFFLINE_AFTER_MS,
          location: position && { lat: position.lat, lng: position.lng },
          last_seen_at: position && new Date(position.at).toISOString(),
        }
      : null,
    eta_seconds: eta,
    eta_at: eta === null ? null : new Date(now + eta * 1000).toISOString(),
  };
}
