import { Redis } from 'ioredis';
import { env } from '../config/env.js';

/** Shared command connection for app reads/writes. */
export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 3,
  lazyConnect: false,
});

/**
 * Creates a dedicated connection. Needed for blocking commands, pub/sub
 * subscribers and BullMQ workers, which cannot share the command connection.
 */
export function createRedisConnection(): Redis {
  return new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
}

export async function closeRedis(): Promise<void> {
  await redis.quit().catch(() => undefined);
}
