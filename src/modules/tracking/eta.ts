import type { Point } from '../../lib/geo.js';
import { PICKUP_STOP_SECONDS, travelSeconds } from '../../lib/travel.js';
import { planRoute, type Job } from '../dispatch/route.js';
import type { OrderStatus } from '../orders/state-machine.js';

/** Usual time from accepting an order to the food being ready. */
export const PREP_SECONDS = 15 * 60;
/** Once cooking overruns the usual time, assume it is always about this far from done. */
const PREP_OVERRUN_SECONDS = 2 * 60;
/** Finding a rider and them reaching the restaurant, used until one is assigned and located. */
const UNKNOWN_RIDER_SECONDS = 5 * 60;

export interface EtaInput {
  status: OrderStatus;
  /** When the restaurant accepted the order. */
  acceptedAt: Date | null;
  restaurant: Point;
  dropoff: Point;
  /** Latest known position of the assigned rider. */
  rider: Point | null;
  /** Everything the rider is carrying or about to collect, this order included. */
  jobs?: Job[];
  id?: string;
}

/** When the rider reaches this customer, counting any stops they make first. */
function arrivalSeconds(input: EtaInput, rider: Point): number {
  const orderId = input.id ?? '';
  const own: Job = {
    orderId,
    pickup: input.status === 'PICKED_UP' ? null : input.restaurant,
    dropoff: input.dropoff,
  };
  const jobs = input.jobs?.some((j) => j.orderId === orderId)
    ? input.jobs.map((j) => (j.orderId === orderId ? own : j))
    : [own];
  return planRoute(rider, jobs).find((s) => s.type === 'dropoff' && s.orderId === orderId)!.seconds;
}

/**
 * Seconds until delivery: whatever is left of cooking, the rider reaching the
 * restaurant, the pickup stop and the ride to the customer. Null when there is
 * nothing to estimate: the restaurant has not accepted, or the order is finished.
 */
export function estimateSeconds(input: EtaInput, now = Date.now()): number | null {
  const { status, restaurant, dropoff, rider } = input;
  const ride = travelSeconds(restaurant, dropoff);

  switch (status) {
    case 'ACCEPTED': {
      const cooked = input.acceptedAt ? (now - input.acceptedAt.getTime()) / 1000 : 0;
      const cooking = Math.max(PREP_SECONDS - cooked, PREP_OVERRUN_SECONDS);
      return Math.round(cooking + UNKNOWN_RIDER_SECONDS + PICKUP_STOP_SECONDS + ride);
    }
    case 'READY':
      return Math.round(rider ? arrivalSeconds(input, rider) : UNKNOWN_RIDER_SECONDS + PICKUP_STOP_SECONDS + ride);
    case 'PICKED_UP':
      return Math.round(arrivalSeconds(input, rider ?? restaurant));
    default:
      return null;
  }
}
