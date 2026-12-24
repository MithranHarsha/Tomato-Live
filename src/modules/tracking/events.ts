import type { Point } from '../../lib/geo.js';
import { redis } from '../../lib/redis.js';

export const orderChannel = (orderId: string) => `orders:${orderId}:changed`;
export const riderChannel = (riderId: string) => `riders:${riderId}:location`;

export interface LocationMessage extends Point {
  /** When the ping arrived, in ms. */
  at: number;
}

/**
 * Tells open tracking streams to re-read an order. Call it after the change commits.
 * It never fails the caller: a lost notice is made up for by the stream's next resync.
 */
export function publishOrderChanged(orderId: string): void {
  redis.publish(orderChannel(orderId), '').catch(() => undefined);
}
