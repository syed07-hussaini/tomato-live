import type { Location } from './schemas.ts';

// Assumptions, not measurements: there is no road map and no traffic data.
const ROAD_FACTOR = 1.3; // roads are longer than a straight line
const METERS_PER_SECOND = 20_000 / 3600; // 20 km/h, a two-wheeler in city traffic
const PICKUP_SECONDS = 120; // collecting the food at the counter

/** Straight-line distance on a sphere (haversine), in meters. */
export function meters(a: Location, b: Location): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2
    + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

export const travelSeconds = (from: Location, to: Location) => (meters(from, to) * ROAD_FACTOR) / METERS_PER_SECOND;

/** Seconds until the food arrives. Before pickup the rider still has to go to the restaurant first. */
export function etaSeconds(rider: Location, restaurant: Location, drop: Location, pickedUp: boolean): number {
  return Math.round(pickedUp
    ? travelSeconds(rider, drop)
    : travelSeconds(rider, restaurant) + PICKUP_SECONDS + travelSeconds(restaurant, drop));
}
