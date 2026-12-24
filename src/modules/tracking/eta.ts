import { haversineMeters, type Point } from '../../lib/geo.js';
import type { OrderStatus } from '../orders/state-machine.js';

/** Average city riding speed including traffic and signals: 20 km/h. */
const SPEED_MPS = 20 / 3.6;
/** Roads are longer than the straight line between two points. */
const ROAD_FACTOR = 1.3;
/** Usual time from accepting an order to the food being ready. */
export const PREP_SECONDS = 15 * 60;
/** Once cooking overruns the usual time, assume it is always about this far from done. */
const PREP_OVERRUN_SECONDS = 2 * 60;
/** Parking, collecting the food and setting off again. */
export const PICKUP_STOP_SECONDS = 2 * 60;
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
}

/** Riding time over a straight-line distance. */
export const rideSeconds = (meters: number) => (meters * ROAD_FACTOR) / SPEED_MPS;

export const travelSeconds = (from: Point, to: Point) => rideSeconds(haversineMeters(from, to));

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
    case 'READY': {
      const approach = rider ? travelSeconds(rider, restaurant) : UNKNOWN_RIDER_SECONDS;
      return Math.round(approach + PICKUP_STOP_SECONDS + ride);
    }
    case 'PICKED_UP':
      return Math.round(rider ? travelSeconds(rider, dropoff) : ride);
    default:
      return null;
  }
}
