const EARTH_RADIUS_M = 6_371_000;
export const METERS_PER_DEG_LAT = 111_320;

export interface Point {
  lat: number;
  lng: number;
}

const toRad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance in meters. */
export function haversineMeters(a: Point, b: Point): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

/** Uniformly random point within radiusM of center. */
export function randomPointNear(center: Point, radiusM: number, rand: () => number = Math.random): Point {
  const r = radiusM * Math.sqrt(rand());
  const theta = rand() * 2 * Math.PI;
  const dLat = (r * Math.cos(theta)) / METERS_PER_DEG_LAT;
  const dLng = (r * Math.sin(theta)) / (METERS_PER_DEG_LAT * Math.cos(toRad(center.lat)));
  return { lat: center.lat + dLat, lng: center.lng + dLng };
}
