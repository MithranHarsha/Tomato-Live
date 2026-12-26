import { env } from '../../config/env.js';
import { query } from '../../lib/db.js';
import { METERS_PER_DEG_LAT, type Point } from '../../lib/geo.js';
import { findNearestRiders } from '../riders/location-store.js';
import type { BatchLimits } from './route.js';

/** A couple of waiting orders is normal; fewer than this is never a surge. */
const MIN_WAITING = 3;
export const SURGE_RADIUS_M = env.DISPATCH_RADIUS_M * 2;
const CLOSEST_RIDERS = 30;
const MAX_RIDERS = 500;
/** In a surge, how long a new order lets older ones go first. */
const YIELD_MS = 3_000;

export interface Demand {
  /** More orders are waiting nearby than riders there have room for. */
  surge: boolean;
  waitingOrders: number;
  freeSlots: number;
}

export interface Policy {
  radiusM: number;
  batch: BatchLimits;
}

const NORMAL: Policy = { radiusM: env.DISPATCH_RADIUS_M, batch: { addedShare: 0.5, delaySeconds: 5 * 60 } };
/** Look further for riders, and accept longer detours to carry two orders at once. */
const SURGE: Policy = { radiusM: SURGE_RADIUS_M, batch: { addedShare: 0.8, delaySeconds: 8 * 60 } };

export const policyFor = ({ surge }: Demand): Policy => (surge ? SURGE : NORMAL);

/** Like measureDemand, but skips counting riders when too few orders are waiting for a surge. */
export async function detectSurge(center: Point): Promise<Demand> {
  const waitingOrders = await countWaiting(center);
  if (waitingOrders < MIN_WAITING) return { surge: false, waitingOrders, freeSlots: 0 };
  // The closest riders often have enough room by themselves, which settles it.
  const closest = await countFreeSlots(center, CLOSEST_RIDERS);
  return compare(waitingOrders, closest >= waitingOrders ? closest : await countFreeSlots(center));
}

/** Compares the orders waiting for a rider around a point with the room riders there have. */
export async function measureDemand(center: Point): Promise<Demand> {
  return compare(await countWaiting(center), await countFreeSlots(center));
}

const compare = (waitingOrders: number, freeSlots: number): Demand => ({
  surge: waitingOrders >= MIN_WAITING && waitingOrders > freeSlots,
  waitingOrders,
  freeSlots,
});

async function countFreeSlots(center: Point, limit = MAX_RIDERS): Promise<number> {
  const riders = await findNearestRiders(center, NORMAL.radiusM, limit);
  const { rows } = await query<{ slots: number }>(
    `SELECT coalesce(sum(greatest(0, r.capacity - r.active_orders - (
              SELECT count(*) FROM offers f
              WHERE f.rider_id = r.id AND f.status = 'PENDING' AND f.expires_at > clock_timestamp()))), 0)::int AS slots
     FROM riders r WHERE r.id = ANY($1::uuid[])`,
    [riders.map((r) => r.riderId)],
  );
  return rows[0]!.slots;
}

/**
 * Whether an order should let others go first: in a surge the free riders go to the
 * orders that have waited longest. It gives way only briefly, so an older order that
 * nobody can take never blocks newer ones.
 */
export async function shouldYield(center: Point, readySince: Date, demand: Demand): Promise<boolean> {
  if (!demand.surge || Date.now() - readySince.getTime() > YIELD_MS) return false;
  return (await countWaiting(center, readySince)) >= demand.freeSlots;
}

/** READY orders around a point with no rider and no open offer, optionally only those ready before a time. */
async function countWaiting(center: Point, before: Date | null = null): Promise<number> {
  const dLat = NORMAL.radiusM / METERS_PER_DEG_LAT;
  const dLng = dLat / Math.cos((center.lat * Math.PI) / 180);
  const { rows } = await query<{ n: number }>(
    `SELECT count(*) AS n
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.status = 'READY' AND o.rider_id IS NULL
       AND r.lat BETWEEN $1::float8 - $3 AND $1::float8 + $3
       AND r.lng BETWEEN $2::float8 - $4 AND $2::float8 + $4
       AND ($5::timestamptz IS NULL OR o.updated_at < $5)
       AND NOT EXISTS (SELECT 1 FROM offers f
                       WHERE f.order_id = o.id AND f.status = 'PENDING' AND f.expires_at > clock_timestamp())`,
    [center.lat, center.lng, dLat, dLng, before],
  );
  return rows[0]!.n;
}
