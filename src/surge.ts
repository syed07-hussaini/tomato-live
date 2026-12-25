import { config } from './config.ts';
import { readPool } from './db.ts';
import { meters, travelSeconds } from './eta.ts';
import { candidatesFor, REJECT_COOLDOWN_SECONDS } from './offers.ts';
import { getRiderLocation, nearestRiders } from './rider-locations.ts';
import type { Location } from './schemas.ts';

// Surge = more orders wait in an area than its riders have free slots. Then the slots should not go to far restaurants.
// This file only SUGGESTS which waiting order is dispatched first. Which rider an order gets, and every lock, check and
// reservation, stays in offers.ts. A wrong or outdated suggestion can cost some time, never a wrong assignment.
// Everything here uses readPool, so the database itself refuses any change from this file.

const GIVE_UP_MS = 1000;
const CLEARLY_BETTER = 30; // seconds. Changing the order for less is not worth it
const MAX_ORDERS = 1000; // near one order
const MAX_REPORT_ORDERS = 5000;
const MAX_CHECKS = 20;
const MAX_AREAS = 50;

type Waiting = Location & { id: string; restaurant_id: string; waited: number; refused_by: string[] };

/**
 * READY orders without a rider and without an open offer (an open offer already holds a slot), oldest first.
 * With `near`: that order, and those close enough to want the same rider, which is at most two radiuses away.
 */
async function waitingNow(near?: Location & { id: string }): Promise<Waiting[]> {
  const { rows } = await readPool.query<Waiting>(
    `SELECT o.id, o.restaurant_id, u.lat, u.lng,
            extract(epoch FROM clock_timestamp() - coalesce(
              (SELECT max(e.created_at) FROM order_events e WHERE e.order_id = o.id AND e.to_status = 'READY'), o.created_at))::float8 AS waited,
            ARRAY(SELECT f.rider_id FROM offers f WHERE f.order_id = o.id AND f.status = 'REJECTED'
                     AND f.responded_at > clock_timestamp() - make_interval(secs => $1)) AS refused_by
       FROM orders o JOIN users u ON u.id = o.restaurant_id
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
        AND ($2::uuid IS NULL OR (abs(u.lat - $5) <= $3 / 111000.0 AND abs(u.lng - $6) * cos(radians($5)) <= $3 / 111000.0))
      ORDER BY o.id = $2 DESC, o.created_at LIMIT $4`,
    [REJECT_COOLDOWN_SECONDS, near?.id, 2 * config.DISPATCH_RADIUS_METERS, near ? MAX_ORDERS : MAX_REPORT_ORDERS, near?.lat ?? 0, near?.lng ?? 0]);
  return rows;
}

/** Demand and supply around a place. `load` includes pending offers, so a reserved slot is not counted as free. */
async function areaAround(at: Location, waiting: Waiting[]) {
  const nearby = await nearestRiders(at, config.DISPATCH_RADIUS_METERS);
  const { rows: [free] } = await readPool.query<{ slots: number }>(
    'SELECT coalesce(sum(capacity - load), 0)::int AS slots FROM riders WHERE user_id = ANY($1::uuid[])', [nearby.map((r) => r.riderId)]);
  const orders = waiting.filter((o) => meters(at, o) <= config.DISPATCH_RADIUS_METERS);
  return { orders, freeSlots: free!.slots, shortage: orders.length > free!.slots };
}

/** The rider that normal dispatch would give this order: its first candidate who has not just refused it. */
const firstChoice = async (order: Waiting) =>
  (await candidatesFor(order.id, order, readPool)).find((c) => !order.refused_by.includes(c.rider_id))?.rider_id;

/** Low is better: a short way to the restaurant, or a long wait. Enough waiting always beats any distance. */
const score = (rider: Location, order: Waiting) => travelSeconds(rider, order) - config.SURGE_WAIT_WEIGHT * order.waited;

/**
 * The order to dispatch before this one, or the order itself when it is its turn. Orders in `skip` had their chance.
 * null: no rider in reach has a free slot, so there is nothing to compare.
 * Never fails and never takes long: with any problem the order is dispatched normally.
 */
export async function firstInLine(orderId: string, skip: ReadonlySet<string> = new Set()): Promise<string | null> {
  if (!config.SURGE) return orderId;
  let timer: NodeJS.Timeout | undefined;
  const tooSlow = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('took too long')), GIVE_UP_MS); });
  try {
    return await Promise.race([findFirst(orderId, skip), tooSlow]);
  } catch (err) {
    console.error(`Surge check for order ${orderId} failed, dispatching normally:`, err);
    return orderId;
  } finally {
    clearTimeout(timer);
  }
}

async function findFirst(orderId: string, skip: ReadonlySet<string>): Promise<string | null> {
  const { rows: [order] } = await readPool.query<Location & { id: string }>(
    'SELECT o.id, u.lat, u.lng FROM orders o JOIN users u ON u.id = o.restaurant_id WHERE o.id = $1', [orderId]);
  // Riders first: when there are none, many orders wait and are retried every 2 s, so this has to end early.
  if (!order) return orderId;
  if (!(await candidatesFor(orderId, order, readPool)).length) return null;
  const waiting = await waitingNow(order);
  const mine = waiting.find((o) => o.id === orderId);
  if (!mine || waiting.length < 2) return orderId; // the usual case: nobody to compare with
  const riderId = await firstChoice(mine);
  const rider = riderId && await getRiderLocation(riderId);
  if (!rider) return orderId;
  const area = await areaAround(rider, waiting);
  if (!area.shortage) return orderId;

  const myScore = score(rider, mine);
  const ahead = area.orders.map((o) => ({ o, score: score(rider, o) }))
    .filter((x) => x.score < myScore - CLEARLY_BETTER && !skip.has(x.o.id)).sort((a, b) => a.score - b.score);
  for (const { o } of ahead.slice(0, MAX_CHECKS)) {
    // NEAREST RIDER RULE: an order may only compete for the rider it would get anyway.
    if (await firstChoice(o) === riderId) return o.id;
  }
  return orderId;
}

/** For operations: where orders wait and how many slots are free around them. Restaurants only, nothing about customers or riders. */
export async function surgeReport() {
  const waiting = await waitingNow();
  const shops = new Map<string, Waiting[]>();
  for (const o of waiting) shops.set(o.restaurant_id, [...(shops.get(o.restaurant_id) ?? []), o]);
  const longest = (orders: Waiting[]) => Math.max(0, Math.round(Math.max(...orders.map((o) => o.waited))));
  const areas = [...shops].map(([restaurant_id, orders]) => ({ restaurant_id, orders, longest_wait_seconds: longest(orders) }))
    .sort((a, b) => b.longest_wait_seconds - a.longest_wait_seconds).slice(0, MAX_AREAS);
  const rows = [];
  for (const { restaurant_id, orders, longest_wait_seconds } of areas) {
    const area = await areaAround(orders[0]!, waiting);
    rows.push({
      restaurant_id, waiting_here: orders.length, longest_wait_seconds,
      waiting_in_area: area.orders.length, free_slots_in_area: area.freeSlots, shortage: area.shortage,
    });
  }
  return { waiting_orders: waiting.length, areas: rows };
}
