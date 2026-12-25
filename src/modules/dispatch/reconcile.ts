import { env } from '../../config/env.js';
import { query } from '../../lib/db.js';
import { haversineMeters, type Point } from '../../lib/geo.js';
import { loadPositions, onlineRiderIds } from '../riders/location-store.js';
import { SURGE_RADIUS_M } from './surge.js';

const MAX_ORDERS = 500;

/** READY orders that have no rider and no rider deciding on them, longest-waiting first. */
async function findUnattended(): Promise<(Point & { id: string })[]> {
  const { rows } = await query<Point & { id: string }>(
    `SELECT o.id, r.lat, r.lng
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.status = 'READY' AND o.rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM offers f
                       WHERE f.order_id = o.id AND f.status = 'PENDING' AND f.expires_at > clock_timestamp())
     ORDER BY o.updated_at
     LIMIT $1`,
    [MAX_ORDERS],
  );
  return rows;
}

async function findFreeRiders(): Promise<{ at: Point; slots: number }[]> {
  const { rows } = await query<{ id: string; slots: number }>(
    `SELECT id, slots FROM (
       SELECT r.id, r.capacity - r.active_orders - (
                SELECT count(*) FROM offers f
                WHERE f.rider_id = r.id AND f.status = 'PENDING' AND f.expires_at > clock_timestamp())::int AS slots
       FROM riders r WHERE r.id = ANY($1::uuid[])
     ) s WHERE slots > 0`,
    [await onlineRiderIds()],
  );
  const positions = await loadPositions(rows.map((r) => r.id));
  return rows.flatMap((r, i) => (positions[i] ? [{ at: positions[i], slots: r.slots }] : []));
}

/**
 * Waiting orders worth dispatching now. Orders are paired with free riders first, so
 * when every rider is busy a backlog costs two queries rather than a dispatch
 * attempt per order. Dispatch itself still decides who is offered what.
 */
export async function findDispatchable(): Promise<string[]> {
  const orders = await findUnattended();
  if (orders.length === 0) return [];
  const riders = await findFreeRiders();

  return orders
    .filter((order) => {
      let nearest: { slots: number } | null = null;
      let distance = Infinity;
      for (const rider of riders) {
        if (rider.slots === 0) continue;
        const d = haversineMeters(order, rider.at);
        if (d < distance) [nearest, distance] = [rider, d];
      }
      if (!nearest || distance > SURGE_RADIUS_M) return false;
      // Beyond the normal radius the order may not be offered, so it does not use up the place.
      if (distance <= env.DISPATCH_RADIUS_M) nearest.slots--;
      return true;
    })
    .map((order) => order.id);
}
