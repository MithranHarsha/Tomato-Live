import type { FastifyReply } from 'fastify';
import { AppError } from './errors.js';
import { redis } from './redis.js';

const WINDOW_MS = 60_000;

/**
 * Counts a request against a limit per minute, and refuses it with 429 once the
 * limit is used up. Counters live in Redis, so the limit holds across instances.
 *
 * If Redis cannot be reached the request goes through: a limiter must not be what
 * takes the API down.
 */
export async function enforceLimit(reply: FastifyReply, name: string, key: string, perMinute: number): Promise<void> {
  const now = Date.now();
  const window = Math.floor(now / WINDOW_MS);
  const counter = `limit:${name}:${key}:${window}`;
  const results = await redis
    .multi()
    .incr(counter)
    .pexpire(counter, WINDOW_MS)
    .exec()
    .catch(() => null);
  const used = Number(results?.[0]?.[1] ?? 0);

  reply.header('x-ratelimit-limit', perMinute).header('x-ratelimit-remaining', Math.max(0, perMinute - used));
  if (used <= perMinute) return;
  reply.header('retry-after', Math.ceil(((window + 1) * WINDOW_MS - now) / 1000));
  throw new AppError(429, 'RATE_LIMITED', `Too many requests: the limit is ${perMinute} per minute`);
}
