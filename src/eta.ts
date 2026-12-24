import type { Location } from './schemas.ts';

// Assumptions, not measurements: there is no road map and no traffic data.
const ROAD_FACTOR = 1.3; // roads are longer than a straight line
const METERS_PER_SECOND = 20_000 / 3600; // 20 km/h, a two-wheeler in city traffic
const PICKUP_SECONDS = 120; // collecting the food at the counter
const HANDOVER_SECONDS = 120; // giving the first customer their food

/** Straight-line distance on a sphere (haversine), in meters. */
export function meters(a: Location, b: Location): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2
    + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** For two places, or for a distance that is already known. */
export const travelSeconds = (from: Location | number, to?: Location) =>
  ((typeof from === 'number' ? from : meters(from, to!)) * ROAD_FACTOR) / METERS_PER_SECOND;

/** Seconds until the food arrives. Before pickup the rider still has to go to the restaurant first. */
export function etaSeconds(rider: Location, restaurant: Location, drop: Location, pickedUp: boolean): number {
  return Math.round(pickedUp
    ? travelSeconds(rider, drop)
    : travelSeconds(rider, restaurant) + PICKUP_SECONDS + travelSeconds(restaurant, drop));
}

/**
 * The same for one rider with several orders, given in delivery order: first every remaining pickup, nearest first,
 * then one customer after the other. Each customer's time includes all stops before theirs.
 */
export function sharedEtaSeconds(rider: Location, orders: { restaurant: Location; drop: Location; pickedUp: boolean }[]): number[] {
  let at = rider;
  let time = 0;
  const pickups = orders.filter((o) => !o.pickedUp).map((o) => o.restaurant).sort((a, b) => meters(rider, a) - meters(rider, b));
  pickups.forEach((restaurant, i) => {
    if (i > 0 && meters(at, restaurant) < 1) return; // the same counter: one stop for both
    time += travelSeconds(at, restaurant) + PICKUP_SECONDS;
    at = restaurant;
  });
  return orders.map(({ drop }) => {
    time += travelSeconds(at, drop);
    at = drop;
    const arrival = Math.round(time);
    time += HANDOVER_SECONDS;
    return arrival;
  });
}
