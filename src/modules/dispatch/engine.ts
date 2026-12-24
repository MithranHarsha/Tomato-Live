import { env } from '../../config/env.js';
import { query, withTransaction } from '../../lib/db.js';
import type { Point } from '../../lib/geo.js';
import { lockOrder } from '../orders/repository.js';
import { findNearestRiders } from '../riders/location-store.js';

/** A rider has this long to accept before the order moves to the next rider. */
export const OFFER_TIMEOUT_MS = 30_000;

// Only the nearest riders are considered, which bounds the work done per order.
const MAX_CANDIDATES = 500;

export type DispatchOutcome =
  | { outcome: 'offered'; offerId: string; riderId: string }
  /** Another rider is still deciding. */
  | { outcome: 'waiting' }
  /** Nobody in range has room right now. */
  | { outcome: 'no_rider' }
  /** The order no longer needs a rider. */
  | { outcome: 'settled' };

interface Candidate {
  riderId: string;
  distanceM: number;
}

/**
 * Moves an order one step closer to having a rider: closes an offer that timed
 * out, then offers the order to the best available rider. It reads all its state
 * from the database, so it can run any number of times, in parallel, for one order.
 */
export async function dispatchOrder(orderId: string): Promise<DispatchOutcome> {
  await expireOverdueOffer(orderId);

  const { rows } = await query<Point & { open: boolean; offered: boolean }>(
    `SELECT r.lat, r.lng,
            (o.status = 'READY' AND o.rider_id IS NULL) AS open,
            EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING') AS offered
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );
  const order = rows[0];
  if (!order?.open) return { outcome: 'settled' };
  if (order.offered) return { outcome: 'waiting' };

  for (const candidate of await rankCandidates(orderId, order)) {
    const result = await tryOffer(orderId, candidate);
    if (result) return result;
  }
  return { outcome: 'no_rider' };
}

async function expireOverdueOffer(orderId: string): Promise<void> {
  await query(
    `UPDATE offers SET status = 'EXPIRED'
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()`,
    [orderId],
  );
}

/**
 * Online riders in range who have room, best first. Riders who already had this
 * order go to the back of the line, so it reaches everyone before anyone twice.
 */
async function rankCandidates(orderId: string, pickup: Point): Promise<Candidate[]> {
  const nearby = await findNearestRiders(pickup, env.DISPATCH_RADIUS_M, MAX_CANDIDATES);
  if (nearby.length === 0) return [];
  const { rows } = await query<Candidate>(
    `SELECT c.id AS "riderId", c.distance AS "distanceM"
     FROM unnest($2::uuid[], $3::float8[]) AS c(id, distance)
     JOIN riders r ON r.id = c.id
     WHERE r.active_orders + (SELECT count(*) FROM offers f
                              WHERE f.rider_id = r.id AND f.status = 'PENDING'
                                AND f.expires_at > clock_timestamp()) < r.capacity
     ORDER BY (SELECT count(*) FROM offers p WHERE p.order_id = $1 AND p.rider_id = r.id), c.distance`,
    [orderId, nearby.map((r) => r.riderId), nearby.map((r) => r.distanceM)],
  );
  return rows;
}

/**
 * Offers the order to one rider, or returns null if that rider has filled up since
 * ranking. Open offers count towards capacity, so a rider is never offered more
 * than they could carry.
 *
 * Each attempt is its own transaction holding one rider lock, taken after the order
 * lock. Trying several riders in one transaction could deadlock with other orders.
 */
async function tryOffer(orderId: string, candidate: Candidate): Promise<DispatchOutcome | null> {
  return withTransaction(async (client) => {
    const order = await lockOrder(orderId, client);
    if (!order || order.status !== 'READY' || order.rider_id) return { outcome: 'settled' };

    const locked = await query<{ capacity: number; active_orders: number }>(
      'SELECT capacity, active_orders FROM riders WHERE id = $1 FOR UPDATE',
      [candidate.riderId],
      client,
    );
    const rider = locked.rows[0];
    if (!rider) return null;
    // A separate statement on purpose: it must see offers committed while we waited for the lock.
    const open = await query<{ n: number }>(
      `SELECT count(*) AS n FROM offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
      [candidate.riderId],
      client,
    );
    if (rider.active_orders + open.rows[0]!.n >= rider.capacity) return null;

    const inserted = await query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, distance_m, expires_at)
       VALUES ($1, $2, $3, clock_timestamp() + $4 * interval '1 millisecond')
       ON CONFLICT (order_id) WHERE status = 'PENDING' DO NOTHING
       RETURNING id`,
      [orderId, candidate.riderId, candidate.distanceM, OFFER_TIMEOUT_MS],
      client,
    );
    const offer = inserted.rows[0];
    return offer ? { outcome: 'offered', offerId: offer.id, riderId: candidate.riderId } : { outcome: 'waiting' };
  });
}
