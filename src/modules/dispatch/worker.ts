import { Worker } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';
import { createRedisConnection } from '../../lib/redis.js';
import { repeat } from '../../lib/repeat.js';
import { dispatchOrder, OFFER_TIMEOUT_MS } from './engine.js';
import { DISPATCH_QUEUE, enqueueDispatch, enqueueOfferTimeout, type DispatchJob } from './queue.js';
import { findDispatchable } from './reconcile.js';

// Kept below the database pool size so that dispatch never starves API requests.
const CONCURRENCY = 10;
const RECONCILE_INTERVAL_MS = 2_000;

/**
 * Starts the dispatch worker and the reconciler.
 *
 * Jobs make dispatch fast; the reconciler makes it certain. It re-queues any order
 * still needing a rider, which covers orders that found nobody available as well as
 * jobs lost to a crash or a Redis restart. Several instances can run side by side.
 */
export function startDispatcher(log: FastifyBaseLogger): () => Promise<void> {
  const connection = createRedisConnection();
  const worker = new Worker<DispatchJob>(
    DISPATCH_QUEUE,
    async (job) => {
      const { orderId } = job.data;
      const result = await dispatchOrder(orderId);
      if (result.outcome === 'offered') {
        log.info({ orderId, riderId: result.riderId, offerId: result.offerId }, 'order offered');
        await enqueueOfferTimeout(orderId, result.offerId, OFFER_TIMEOUT_MS);
      }
    },
    { connection, concurrency: CONCURRENCY },
  );
  worker.on('failed', (job, err) => log.error({ err, orderId: job?.data.orderId }, 'dispatch job failed'));
  worker.on('error', (err) => log.error({ err }, 'dispatch worker error'));

  const stopReconciler = repeat(
    RECONCILE_INTERVAL_MS,
    async () => enqueueDispatch(await findDispatchable()),
    (err) => log.error({ err }, 'dispatch reconciliation failed'),
  );

  return async () => {
    await stopReconciler();
    await worker.close();
    await connection.quit().catch(() => undefined);
  };
}
