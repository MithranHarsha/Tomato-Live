import type { Point } from '../../lib/geo.js';
import { redis } from '../../lib/redis.js';

/**
 * Live rider positions, held in Redis only. Two sorted sets cover everything:
 *   riders:geo   GEO index, rider id -> position   (nearest-rider search)
 *   riders:seen  rider id -> last ping, in ms      (who is online)
 *
 * A ping overwrites the rider's previous entry in both, so a ping costs one
 * O(log n) round trip, memory stays constant per rider and Postgres sees none of it.
 */
const GEO_KEY = 'riders:geo';
const SEEN_KEY = 'riders:seen';

/** Riders silent for this long are offline. */
export const OFFLINE_AFTER_MS = 60_000;

/** Redis GEO uses Web Mercator, which cannot represent positions closer to the poles. */
export const MAX_GEO_LAT = 85.05112878;

export interface RiderPosition extends Point {
  riderId: string;
  seenAt: Date;
}

export interface NearbyRider extends RiderPosition {
  distanceM: number;
}

const isFresh = (seenMs: number, now: number) => now - seenMs < OFFLINE_AFTER_MS;

export async function recordLocation(riderId: string, point: Point, now = Date.now()): Promise<void> {
  // MULTI so a rider is never in one set without the other.
  const results = await redis
    .multi()
    .geoadd(GEO_KEY, point.lng, point.lat, riderId)
    .zadd(SEEN_KEY, now, riderId)
    .exec();
  const failure = results?.find(([err]) => err)?.[0];
  if (!results || failure) throw failure ?? new Error('rider location write was aborted');
}

/** The rider's live position, or null when they are offline. */
export async function getLivePosition(riderId: string, now = Date.now()): Promise<RiderPosition | null> {
  const [positions, seen] = await Promise.all([redis.geopos(GEO_KEY, riderId), redis.zscore(SEEN_KEY, riderId)]);
  const position = positions[0];
  if (!position || seen === null || !isFresh(Number(seen), now)) return null;
  return { riderId, lng: Number(position[0]), lat: Number(position[1]), seenAt: new Date(Number(seen)) };
}

/**
 * Online riders within radiusM of a point, nearest first. Freshness is checked
 * here as well as by the sweeper, so a silent rider is never returned.
 */
export async function findNearestRiders(
  center: Point,
  radiusM: number,
  limit: number,
  now = Date.now(),
): Promise<NearbyRider[]> {
  const hits = (await redis.geosearch(
    GEO_KEY,
    'FROMLONLAT',
    center.lng,
    center.lat,
    'BYRADIUS',
    radiusM,
    'm',
    'ASC',
    'COUNT',
    limit,
    'WITHCOORD',
    'WITHDIST',
  )) as unknown as [id: string, distance: string, coord: [lng: string, lat: string]][];
  if (hits.length === 0) return [];

  const seen = await redis.zmscore(SEEN_KEY, ...hits.map(([id]) => id));
  return hits.flatMap(([riderId, distance, [lng, lat]], i) => {
    const seenMs = Number(seen[i] ?? 0);
    if (!isFresh(seenMs, now)) return [];
    return [{ riderId, lat: Number(lat), lng: Number(lng), distanceM: Number(distance), seenAt: new Date(seenMs) }];
  });
}
