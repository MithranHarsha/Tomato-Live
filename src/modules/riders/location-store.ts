import { batch } from '../../lib/batch.js';
import type { Point } from '../../lib/geo.js';
import { redis } from '../../lib/redis.js';
import { riderChannel, type LocationMessage } from '../tracking/events.js';

/**
 * Live rider positions, held in Redis only. Two sorted sets cover everything:
 *   riders:geo   GEO index, rider id -> position   (nearest-rider search)
 *   riders:seen  rider id -> last ping, in ms      (who is online)
 *
 * A ping overwrites the rider's previous entry in both, so memory stays constant per
 * rider, each ping is O(log n) and Postgres sees none of it.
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

// A script so that a rider is never in one set without the other.
const STORE_PINGS = `
for i = 1, #ARGV, 6 do
  redis.call('GEOADD', KEYS[1], ARGV[i + 1], ARGV[i + 2], ARGV[i])
  redis.call('ZADD', KEYS[2], ARGV[i + 3], ARGV[i])
  redis.call('PUBLISH', ARGV[i + 4], ARGV[i + 5])
end
`;

interface Ping extends LocationMessage {
  riderId: string;
}

// Riders ping all the time, so pings arriving together share a round trip.
const storePing = batch<Ping, void>(async (pings) => {
  const args = pings.flatMap(({ riderId, lat, lng, at }) => {
    const message: LocationMessage = { lat, lng, at };
    return [riderId, lng, lat, at, riderChannel(riderId), JSON.stringify(message)];
  });
  await redis.eval(STORE_PINGS, 2, GEO_KEY, SEEN_KEY, ...args);
  return pings.map(() => undefined);
}, 20);

/** Stores a ping and announces it to anyone tracking the rider. */
export function recordLocation(riderId: string, point: Point, now = Date.now()): Promise<void> {
  return storePing({ riderId, lat: point.lat, lng: point.lng, at: now });
}

/** The rider's live position, or null when they are offline. */
export async function getLivePosition(riderId: string, now = Date.now()): Promise<RiderPosition | null> {
  const [positions, seen] = await Promise.all([redis.geopos(GEO_KEY, riderId), redis.zscore(SEEN_KEY, riderId)]);
  const position = positions[0];
  if (!position || seen === null || !isFresh(Number(seen), now)) return null;
  return { riderId, lng: Number(position[0]), lat: Number(position[1]), seenAt: new Date(Number(seen)) };
}

export function onlineRiderIds(now = Date.now()): Promise<string[]> {
  return redis.zrangebyscore(SEEN_KEY, `(${now - OFFLINE_AFTER_MS}`, '+inf');
}

/** Positions in the order the riders were given; null for any without one. */
export async function loadPositions(riderIds: string[]): Promise<(Point | null)[]> {
  if (riderIds.length === 0) return [];
  const positions = await redis.geopos(GEO_KEY, ...riderIds);
  return positions.map((p) => (p ? { lng: Number(p[0]), lat: Number(p[1]) } : null));
}

/** Which of the given riders are online. */
export async function onlineRiders(riderIds: string[], now = Date.now()): Promise<Set<string>> {
  if (riderIds.length === 0) return new Set();
  const seen = await redis.zmscore(SEEN_KEY, ...riderIds);
  return new Set(riderIds.filter((_, i) => isFresh(Number(seen[i] ?? 0), now)));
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

// Runs atomically, so a ping either lands before (the rider is no longer stale and
// is kept) or after (the rider comes straight back online). It is never lost.
const EVICT_STALE = `
local stale = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'WITHSCORES', 'LIMIT', 0, ARGV[2])
local out = {}
for i = 1, #stale, 2 do
  local pos = redis.call('GEOPOS', KEYS[1], stale[i])[1]
  redis.call('ZREM', KEYS[1], stale[i])
  redis.call('ZREM', KEYS[2], stale[i])
  if pos then out[#out + 1] = { stale[i], stale[i + 1], pos[1], pos[2] } end
end
return out
`;

/** Removes up to `max` riders who went silent, returning their last known positions. */
export async function evictStaleRiders(now = Date.now(), max = 500): Promise<RiderPosition[]> {
  const cutoff = now - OFFLINE_AFTER_MS;
  const rows = (await redis.eval(EVICT_STALE, 2, GEO_KEY, SEEN_KEY, cutoff, max)) as [string, string, string, string][];
  return rows.map(([riderId, seen, lng, lat]) => ({
    riderId,
    lat: Number(lat),
    lng: Number(lng),
    seenAt: new Date(Number(seen)),
  }));
}
