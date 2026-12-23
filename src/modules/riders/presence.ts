import type { FastifyBaseLogger } from 'fastify';
import { query } from '../../lib/db.js';
import { evictStaleRiders, getLivePosition } from './location-store.js';

const SWEEP_INTERVAL_MS = 5_000;

/** Takes silent riders offline and saves their last known position. Returns how many were evicted. */
export async function sweepOfflineRiders(now = Date.now()): Promise<number> {
  const stale = await evictStaleRiders(now);
  if (stale.length === 0) return 0;
  await query(
    `UPDATE riders r
     SET last_lat = s.lat, last_lng = s.lng, last_seen_at = s.seen_at
     FROM unnest($1::uuid[], $2::float8[], $3::float8[], $4::timestamptz[]) AS s(id, lat, lng, seen_at)
     WHERE r.id = s.id AND (r.last_seen_at IS NULL OR r.last_seen_at < s.seen_at)`,
    [stale.map((r) => r.riderId), stale.map((r) => r.lat), stale.map((r) => r.lng), stale.map((r) => r.seenAt)],
  );
  return stale.length;
}

/**
 * Runs the sweep on a timer. Safe on several instances at once: eviction is
 * atomic in Redis, so each silent rider is handled by exactly one of them.
 * Returns a function that stops the timer and waits for a running sweep.
 */
export function startPresenceSweeper(log: FastifyBaseLogger): () => Promise<void> {
  let running: Promise<void> | null = null;
  const timer = setInterval(() => {
    running ??= sweepOfflineRiders()
      .then((count) => {
        if (count > 0) log.info({ count }, 'riders went offline');
      })
      .catch((err: unknown) => log.error({ err }, 'presence sweep failed'))
      .finally(() => {
        running = null;
      });
  }, SWEEP_INTERVAL_MS);

  return async () => {
    clearInterval(timer);
    await running;
  };
}

export async function getRiderStatus(id: string) {
  const { rows } = await query<{
    capacity: number;
    active_orders: number;
    last_lat: number | null;
    last_lng: number | null;
    last_seen_at: Date | null;
  }>('SELECT capacity, active_orders, last_lat, last_lng, last_seen_at FROM riders WHERE id = $1', [id]);
  const rider = rows[0];
  if (!rider) return null;

  const live = await getLivePosition(id);
  const saved =
    rider.last_lat !== null && rider.last_lng !== null ? { lat: rider.last_lat, lng: rider.last_lng } : null;
  return {
    id,
    online: live !== null,
    capacity: rider.capacity,
    active_orders: rider.active_orders,
    location: live ? { lat: live.lat, lng: live.lng } : saved,
    last_seen_at: (live?.seenAt ?? rider.last_seen_at)?.toISOString() ?? null,
  };
}
