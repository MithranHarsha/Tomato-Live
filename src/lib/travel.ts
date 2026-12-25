import { haversineMeters, type Point } from './geo.js';

/** Average city riding speed including traffic and signals: 20 km/h. */
const SPEED_MPS = 20 / 3.6;
/** Roads are longer than the straight line between two points. */
const ROAD_FACTOR = 1.3;
/** Parking, collecting the food and setting off again. */
export const PICKUP_STOP_SECONDS = 2 * 60;
/** Handing over the food, which delays any stop after it. */
export const DROPOFF_STOP_SECONDS = 60;

/** Riding time over a straight-line distance. */
export const rideSeconds = (meters: number) => (meters * ROAD_FACTOR) / SPEED_MPS;

export const travelSeconds = (from: Point, to: Point) => rideSeconds(haversineMeters(from, to));
