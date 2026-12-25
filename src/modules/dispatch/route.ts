import { haversineMeters, type Point } from '../../lib/geo.js';
import { DROPOFF_STOP_SECONDS, PICKUP_STOP_SECONDS, travelSeconds } from '../../lib/travel.js';

/** An order a rider has to finish. */
export interface Job {
  orderId: string;
  /** Null once the food has been collected. */
  pickup: Point | null;
  dropoff: Point;
}

interface Stop {
  orderId: string;
  type: 'pickup' | 'dropoff';
  at: Point;
}

export interface TimedStop extends Stop {
  /** Seconds from now until the food is collected, or handed over. */
  seconds: number;
}

/** Orders collected this close together share one stop. */
const SAME_PLACE_M = 50;

function timeStops(start: Point, stops: Stop[]): TimedStop[] {
  let here = start;
  let seconds = 0;
  let previous: Stop | null = null;
  return stops.map((stop) => {
    seconds += travelSeconds(here, stop.at);
    here = stop.at;
    if (stop.type === 'pickup') {
      const shared = previous?.type === 'pickup' && haversineMeters(previous.at, stop.at) <= SAME_PLACE_M;
      if (!shared) seconds += PICKUP_STOP_SECONDS;
    }
    const timed = { ...stop, seconds };
    if (stop.type === 'dropoff') seconds += DROPOFF_STOP_SECONDS;
    previous = stop;
    return timed;
  });
}

const duration = (route: TimedStop[]) => route.at(-1)?.seconds ?? 0;

/**
 * Orders the stops for a rider by adding one job at a time wherever it lengthens
 * the route least. For two orders this tries every sensible sequence, and earlier
 * jobs keep their relative order, so a rider's route is not reshuffled.
 */
export function planRoute(start: Point, jobs: Job[]): TimedStop[] {
  let route: Stop[] = [];
  for (const { orderId, pickup, dropoff } of jobs) {
    const drop: Stop = { orderId, type: 'dropoff', at: dropoff };
    let best: TimedStop[] | null = null;
    // Without a pickup, only the position of the dropoff varies.
    for (let i = 0; i <= (pickup ? route.length : 0); i++) {
      const collected: Stop[] = pickup ? [{ orderId, type: 'pickup', at: pickup }] : [];
      for (let j = i; j <= route.length; j++) {
        const option = timeStops(start, [
          ...route.slice(0, i),
          ...collected,
          ...route.slice(i, j),
          drop,
          ...route.slice(j),
        ]);
        // On a tie the later position wins, which leaves earlier stops where they were.
        if (!best || duration(option) < duration(best) + 0.001) best = option;
      }
    }
    route = best!;
  }
  return timeStops(start, route);
}

export interface BatchLimits {
  /** Largest share of the time the order would take on its own that it may add to the route. */
  addedShare: number;
  /** Longest an order the rider already has may be held up. */
  delaySeconds: number;
}

/**
 * Seconds a new order adds to a rider's route, or null when it is not on their way:
 * it would add too much riding, or keep a customer they already serve waiting.
 */
export function batchCost(start: Point, jobs: Job[], extra: Job, limits: BatchLimits): number | null {
  if (jobs.length === 0 || !extra.pickup) return null;
  const before = planRoute(start, jobs);
  const after = planRoute(start, [...jobs, extra]);

  const added = duration(after) - duration(before);
  const alone = PICKUP_STOP_SECONDS + travelSeconds(extra.pickup, extra.dropoff);
  if (added > alone * limits.addedShare) return null;

  const arrival = (route: TimedStop[], orderId: string) =>
    route.find((s) => s.type === 'dropoff' && s.orderId === orderId)!.seconds;
  const heldUp = jobs.some((j) => arrival(after, j.orderId) - arrival(before, j.orderId) > limits.delaySeconds);
  return heldUp ? null : added;
}
