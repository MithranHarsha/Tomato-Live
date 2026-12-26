import { query, withTransaction } from '../../lib/db.js';
import type { Point } from '../../lib/geo.js';
import { lockOrder } from '../orders/repository.js';
import { findNearestRiders } from '../riders/location-store.js';
import { loadJobs } from './jobs.js';
import { batchCost, type Job } from './route.js';
import { detectSurge, policyFor, shouldYield, type Policy } from './surge.js';

/** A rider has this long to accept before the order moves to the next rider. */
export const OFFER_TIMEOUT_MS = 30_000;

// Usually one of the closest riders is free, so the rest are only looked at when none is.
const CLOSEST_RIDERS = 30;
const MAX_CANDIDATES = 500;

export type DispatchOutcome =
  | { outcome: 'offered'; offerId: string; riderId: string }
  /** Another rider is still deciding. */
  | { outcome: 'waiting' }
  /** Nobody in range has room right now, or older orders go first. */
  | { outcome: 'no_rider' }
  /** The order no longer needs a rider. */
  | { outcome: 'settled' };

interface Candidate {
  riderId: string;
  distanceM: number;
  batched: boolean;
}

/**
 * Moves an order one step closer to having a rider: closes an offer that timed
 * out, then offers the order to the best available rider. It reads all its state
 * from the database, so it can run any number of times, in parallel, for one order.
 */
export async function dispatchOrder(orderId: string): Promise<DispatchOutcome> {
  const { rows } = await query<
    Point & { dlat: number; dlng: number; ready_since: Date; open: boolean; offered: boolean; overdue: boolean }
  >(
    `SELECT r.lat, r.lng, o.delivery_lat AS dlat, o.delivery_lng AS dlng, o.updated_at AS ready_since,
            (o.status = 'READY' AND o.rider_id IS NULL) AS open,
            f.id IS NOT NULL AS offered, coalesce(f.expires_at <= clock_timestamp(), false) AS overdue
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     LEFT JOIN offers f ON f.order_id = o.id AND f.status = 'PENDING'
     WHERE o.id = $1`,
    [orderId],
  );
  const order = rows[0];
  if (order?.overdue) await expireOverdueOffer(orderId);
  if (!order?.open) return { outcome: 'settled' };
  if (order.offered && !order.overdue) return { outcome: 'waiting' };

  const pickup = { lat: order.lat, lng: order.lng };
  const job = { orderId, pickup, dropoff: { lat: order.dlat, lng: order.dlng } };
  const demand = await detectSurge(pickup);
  if (await shouldYield(pickup, order.ready_since, demand)) return { outcome: 'no_rider' };

  for (const candidate of await rankCandidates(job, pickup, policyFor(demand))) {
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
 * Online riders in range who have room, best first. That is the nearest rider,
 * except that one already collecting or delivering along the same route comes
 * first, since the order costs them little extra. Riders who already had this order
 * go to the back of the line, so it reaches everyone before anyone twice.
 */
async function rankCandidates(job: Job, pickup: Point, policy: Policy): Promise<Candidate[]> {
  const closest = await rankNearest(CLOSEST_RIDERS, job, pickup, policy);
  if (closest[0]?.tries === 0) return closest;
  return rankNearest(MAX_CANDIDATES, job, pickup, policy);
}

async function rankNearest(
  limit: number,
  job: Job,
  pickup: Point,
  policy: Policy,
): Promise<(Candidate & { tries: number })[]> {
  const nearby = await findNearestRiders(pickup, policy.radiusM, limit);
  if (nearby.length === 0) return [];
  const { rows } = await query<{ id: string; active: number; tries: number }>(
    `SELECT r.id, r.active_orders AS active,
            (SELECT count(*) FROM offers p WHERE p.order_id = $1 AND p.rider_id = r.id) AS tries
     FROM riders r
     WHERE r.id = ANY($2::uuid[])
       AND r.active_orders + (SELECT count(*) FROM offers f
                              WHERE f.rider_id = r.id AND f.status = 'PENDING'
                                AND f.expires_at > clock_timestamp()) < r.capacity`,
    [job.orderId, nearby.map((r) => r.riderId)],
  );
  const free = new Map(rows.map((r) => [r.id, r]));
  const jobs = await loadJobs(rows.filter((r) => r.active > 0).map((r) => r.id));

  return nearby
    .flatMap((rider) => {
      const state = free.get(rider.riderId);
      if (!state) return [];
      const added = batchCost(rider, jobs.get(rider.riderId) ?? [], job, policy.batch);
      return [{ riderId: rider.riderId, distanceM: rider.distanceM, batched: added !== null, tries: state.tries, added }];
    })
    .sort(
      (a, b) =>
        a.tries - b.tries ||
        Number(b.batched) - Number(a.batched) ||
        (a.added ?? 0) - (b.added ?? 0) ||
        a.distanceM - b.distanceM,
    );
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
      `INSERT INTO offers (order_id, rider_id, distance_m, batched, expires_at)
       VALUES ($1, $2, $3, $4, clock_timestamp() + $5 * interval '1 millisecond')
       ON CONFLICT (order_id) WHERE status = 'PENDING' DO NOTHING
       RETURNING id`,
      [orderId, candidate.riderId, candidate.distanceM, candidate.batched, OFFER_TIMEOUT_MS],
      client,
    );
    const offer = inserted.rows[0];
    return offer ? { outcome: 'offered', offerId: offer.id, riderId: candidate.riderId } : { outcome: 'waiting' };
  });
}
