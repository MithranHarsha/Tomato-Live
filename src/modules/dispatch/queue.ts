import { Queue } from 'bullmq';
import { query } from '../../lib/db.js';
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

/** Asks the worker to move an order on, unless the rider answered the offer in time. */
export async function requeueIfUnanswered(orderId: string, offerId: string): Promise<void> {
  const { rowCount } = await query(`SELECT 1 FROM offers WHERE id = $1 AND status = 'PENDING'`, [offerId]);
  if (rowCount) await enqueueDispatch([orderId]);
}
