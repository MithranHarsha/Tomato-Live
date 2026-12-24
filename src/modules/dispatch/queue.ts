import { Queue } from 'bullmq';
import { redis } from '../../lib/redis.js';

export const DISPATCH_QUEUE = 'dispatch';

export interface DispatchJob {
  orderId: string;
}

const queue = new Queue<DispatchJob>(DISPATCH_QUEUE, {
  connection: redis,
  // Jobs carry no state worth keeping: Postgres decides what an order needs.
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
});

/** Asks the worker to look at an order now. Repeat calls while it is still queued are merged. */
export async function enqueueDispatch(orderIds: string[]): Promise<void> {
  if (orderIds.length === 0) return;
  await queue.addBulk(
    orderIds.map((orderId) => ({ name: 'dispatch', data: { orderId }, opts: { jobId: `dispatch-${orderId}` } })),
  );
}

/** Asks the worker to look at an order again once an offer has timed out. */
export async function enqueueOfferTimeout(orderId: string, offerId: string, delayMs: number): Promise<void> {
  await queue.add('timeout', { orderId }, { jobId: `timeout-${offerId}`, delay: delayMs });
}
