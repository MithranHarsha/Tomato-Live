import { Readable } from 'node:stream';
import type { Subscriber } from '../../lib/pubsub.js';
import { isTerminal, type OrderStatus } from '../orders/state-machine.js';
import { orderChannel, riderChannel, ROUTE_CHANGED, type LocationMessage } from './events.js';
import { loadRiderPosition, loadTrackedOrder, presentTracking, type TrackedOrder } from './state.js';

/**
 * How often a stream re-reads everything. This keeps the connection alive, moves
 * the ETA on between pings, and recovers from any notice Redis did not deliver.
 */
const RESYNC_INTERVAL_MS = 15_000;

type EventName = 'snapshot' | 'status' | 'location';

export interface TrackingStream {
  stream: Readable;
  /** Ends the response cleanly, e.g. on shutdown. */
  end: () => void;
}

export interface StreamOptions {
  resyncMs?: number;
  onError?: (err: unknown) => void;
}

/**
 * An order's live updates as server-sent events. It opens with a snapshot and ends
 * after the final status. Every event carries the full state, so a client can
 * render the latest one without piecing earlier ones together.
 *
 * Notices only trigger a re-read of the database, which is the source of truth for
 * status. Locations come straight from the message, so pings cost no queries.
 */
export async function openTrackingStream(
  subscriber: Subscriber,
  orderId: string,
  { resyncMs = RESYNC_INTERVAL_MS, onError = () => undefined }: StreamOptions = {},
): Promise<TrackingStream> {
  let order: TrackedOrder | null = null;
  let position: LocationMessage | null = null;
  let followedRider: string | null = null;
  let stopRider = () => {};
  let stopOrder = () => {};
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  const out = new Readable({
    read() {},
    destroy(err, done) {
      closed = true;
      clearInterval(timer);
      stopOrder();
      stopRider();
      done(err);
    },
  });

  const end = () => {
    if (closed) return;
    closed = true;
    out.push(null);
  };

  const send = (event: EventName, state: TrackedOrder) => {
    // The id is the status last seen, which tells a reconnecting client's needs apart (see routes).
    const data = JSON.stringify({ type: event, ...presentTracking(state, position) });
    out.push(`event: ${event}\nid: ${state.status}\ndata: ${data}\n\n`);
  };

  const onRiderMessage = (message: string) => {
    if (message === ROUTE_CHANGED) return enqueue(false);
    const next = JSON.parse(message) as LocationMessage;
    if (closed || !order || (position && next.at < position.at)) return;
    position = next;
    // A client too slow to keep up skips positions, never statuses.
    if (out.readableLength < out.readableHighWaterMark) send('location', order);
  };

  // An order gets at most one rider, so there is never a previous one to leave.
  const followRider = async (riderId: string) => {
    if (riderId === followedRider) return;
    const stop = await subscriber.subscribe(riderChannel(riderId), onRiderMessage);
    if (closed) return stop();
    stopRider = stop;
    followedRider = riderId;
  };

  const refresh = async (snapshot: boolean) => {
    if (closed) return;
    const next = await loadTrackedOrder(orderId);
    if (next.riderId && !isTerminal(next.status)) {
      await followRider(next.riderId);
      // A ping may arrive meanwhile, so keep whichever position is newer.
      const stored = await loadRiderPosition(next.riderId);
      if (stored && (!position || stored.at > position.at)) position = stored;
    }
    if (closed) return;

    const previous = order;
    order = next;
    if (previous) {
      // One event per status passed, even if several changes landed before this read.
      const missed: OrderStatus[] = next.history.slice(previous.history.length);
      for (const status of missed) send('status', { ...next, status });
      const otherChange = previous.riderId !== next.riderId || previous.paymentStatus !== next.paymentStatus;
      const routeChanged = JSON.stringify(previous.jobs) !== JSON.stringify(next.jobs);
      if (missed.length === 0 && otherChange) send('status', next);
      else if (missed.length === 0 && (snapshot || routeChanged)) send('snapshot', next);
    } else {
      send('snapshot', next);
    }
    if (isTerminal(next.status)) end();
  };

  // Refreshes run one at a time, so events go out in order.
  let queue = Promise.resolve();
  const enqueue = (snapshot: boolean) => {
    queue = queue.then(() => refresh(snapshot)).catch(onError);
  };

  try {
    // Subscribe before the first read, so no change can fall between the two.
    stopOrder = await subscriber.subscribe(orderChannel(orderId), () => enqueue(false));
    queue = refresh(true);
    await queue;
  } catch (err) {
    out.destroy();
    throw err;
  }
  if (!closed) timer = setInterval(() => enqueue(true), resyncMs);
  return { stream: out, end };
}
