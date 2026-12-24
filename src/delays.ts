import { config } from './config.ts';
import { pool } from './db.ts';
import { travelSeconds } from './eta.ts';
import type { Status } from './order-state.ts';
import { onlineRiders } from './rider-locations.ts';

export const DELAY_CATEGORIES = [
  'NOT_LATE', 'AWAITING_PAYMENT', 'RESTAURANT_SLOW_TO_ACCEPT', 'KITCHEN_SLOW', 'NO_RIDER_AVAILABLE',
  'RIDERS_DECLINED', 'RIDER_SLOW_TO_PICK_UP', 'RIDER_SLOW_ON_ROAD', 'RIDER_OFFLINE', 'UNKNOWN',
] as const;
export type DelayCategory = (typeof DELAY_CATEGORIES)[number];

/** What really happened to an order, from Postgres, plus whether its rider is online, from Redis. */
export type Timeline = {
  order_id: string; restaurant_id: string; rider_id: string | null; status: Status; now: Date;
  placed_at: Date; paid_at: Date | null; accepted_at: Date | null; ready_at: Date | null;
  assigned_at: Date | null; picked_up_at: Date | null; delivered_at: Date | null;
  unanswered_offers: number; // refused or timed out
  road_estimate_minutes: number; rider_offline: boolean;
};
/** One measured step. minutes and limit are the evidence behind a category. */
export type Evidence = { category: DelayCategory; minutes: number; limit: number; ongoing: boolean };
export type Delay = {
  late: boolean;
  category: DelayCategory; // the biggest cause
  supported: DelayCategory[]; // everything the evidence allows; nothing else may be claimed
  delay_minutes: number; // time spent above the limits
  evidence: Evidence[];
};

/** Decides from timestamps only. The limits are our own assumptions, set in the environment (see .env.example). */
export function classify(t: Timeline): Delay {
  const step = (category: DelayCategory, limit: number, from: Date | null, to: Date | null, isCurrent: boolean): Evidence[] => {
    const end = to ?? (isCurrent ? t.now : null);
    if (!from || !end) return []; // a timestamp is missing: no evidence, so no claim
    return [{ category, limit, ongoing: !to, minutes: (end.getTime() - from.getTime()) / 60_000 }];
  };
  if (t.status === 'CANCELLED') return { late: false, category: 'NOT_LATE', supported: ['NOT_LATE'], delay_minutes: 0, evidence: [] };

  const noRider = t.unanswered_offers >= config.DELAY_DECLINED_OFFERS ? 'RIDERS_DECLINED' : 'NO_RIDER_AVAILABLE';
  const steps = [
    ...step('AWAITING_PAYMENT', config.DELAY_PAYMENT_MINUTES, t.placed_at, t.paid_at, t.status === 'PLACED'),
    ...step('RESTAURANT_SLOW_TO_ACCEPT', config.DELAY_ACCEPT_MINUTES, t.paid_at, t.accepted_at, t.status === 'PLACED'),
    ...step('KITCHEN_SLOW', config.DELAY_KITCHEN_MINUTES, t.accepted_at, t.ready_at, t.status === 'ACCEPTED'),
    ...step(noRider, config.DELAY_RIDER_SEARCH_MINUTES, t.ready_at, t.assigned_at, t.status === 'READY' && !t.rider_id),
    ...step('RIDER_SLOW_TO_PICK_UP', config.DELAY_PICKUP_MINUTES, t.assigned_at, t.picked_up_at, t.status === 'READY'),
    ...step('RIDER_SLOW_ON_ROAD', t.road_estimate_minutes + config.DELAY_ROAD_MINUTES, t.picked_up_at, t.delivered_at, t.status === 'PICKED_UP'),
  ];
  const over = steps.filter((s) => s.minutes > s.limit);
  let delayMinutes = over.reduce((sum, s) => sum + s.minutes - s.limit, 0);

  // A silent rider explains a slow pickup or trip better than "slow" does.
  const riderStep = over.find((s) => s.ongoing && (s.category === 'RIDER_SLOW_TO_PICK_UP' || s.category === 'RIDER_SLOW_ON_ROAD'));
  if (riderStep && t.rider_offline) over.unshift({ ...riderStep, category: 'RIDER_OFFLINE' });

  if (!over.length) {
    const [total] = step('UNKNOWN', config.DELAY_TOTAL_MINUTES, t.placed_at, t.delivered_at, true);
    if (total!.minutes <= total!.limit) return { late: false, category: 'NOT_LATE', supported: ['NOT_LATE'], delay_minutes: 0, evidence: steps };
    over.push(total!); // late, but no single step shows why: say so instead of guessing
    delayMinutes = total!.minutes - total!.limit;
  }
  over.sort((a, b) => (b.minutes - b.limit) - (a.minutes - a.limit));
  return {
    late: true, category: over[0]!.category, supported: over.map((s) => s.category),
    delay_minutes: delayMinutes, evidence: [...over, ...steps.filter((s) => s.minutes <= s.limit)],
  };
}

async function readTimelines(where: string, params: unknown[]): Promise<Timeline[]> {
  const { rows } = await pool.query(
    `SELECT o.id AS order_id, o.restaurant_id, o.rider_id, o.status, clock_timestamp() AS now, o.created_at AS placed_at,
            p.paid_at, e.accepted_at, e.ready_at, f.assigned_at, e.picked_up_at, e.delivered_at, f.unanswered_offers,
            u.lat, u.lng, o.drop_lat, o.drop_lng
       FROM orders o
       JOIN users u ON u.id = o.restaurant_id
       CROSS JOIN LATERAL (SELECT min(created_at) AS paid_at FROM payment_events WHERE order_id = o.id AND outcome = 'PAID') p
       CROSS JOIN LATERAL (SELECT min(created_at) FILTER (WHERE to_status = 'ACCEPTED') AS accepted_at,
                                  min(created_at) FILTER (WHERE to_status = 'READY') AS ready_at,
                                  min(created_at) FILTER (WHERE to_status = 'PICKED_UP') AS picked_up_at,
                                  min(created_at) FILTER (WHERE to_status = 'DELIVERED') AS delivered_at
                             FROM order_events WHERE order_id = o.id) e
       CROSS JOIN LATERAL (SELECT min(responded_at) FILTER (WHERE status = 'ACCEPTED') AS assigned_at,
                                  (count(*) FILTER (WHERE status IN ('REJECTED', 'EXPIRED')))::int AS unanswered_offers
                             FROM offers WHERE order_id = o.id) f
      WHERE ${where}`, params);
  const riding = (r: { rider_id: string | null; status: Status }) => r.rider_id !== null && (r.status === 'READY' || r.status === 'PICKED_UP');
  const online = await onlineRiders([...new Set(rows.filter(riding).map((r) => r.rider_id as string))]);
  return rows.map(({ lat, lng, drop_lat, drop_lng, ...r }) => ({
    ...r,
    road_estimate_minutes: travelSeconds({ lat, lng }, { lat: drop_lat, lng: drop_lng }) / 60,
    rider_offline: riding(r) && !online.has(r.rider_id),
  }));
}

export async function readDelay(orderId: string): Promise<Delay> {
  const [timeline] = await readTimelines('o.id = $1', [orderId]);
  return classify(timeline!);
}

const MAX_ORDERS = 5000;
const MAX_ATTENTION = 50;
const round = (n: number) => Math.round(n * 10) / 10;

/** What went wrong recently, for one restaurant or, with null, for everyone. */
export async function delayReport(hours: number, restaurantId: string | null) {
  const timelines = await readTimelines(
    `o.id IN (SELECT id FROM orders WHERE created_at > now() - make_interval(hours => $1) AND status <> 'CANCELLED'
                AND ($2::uuid IS NULL OR restaurant_id = $2) ORDER BY created_at DESC LIMIT ${MAX_ORDERS})`, [hours, restaurantId]);
  const all = timelines.map((t) => ({ t, delay: classify(t) }));
  const late = all.filter((x) => x.delay.late);
  const average = (list: typeof all) => (list.length ? round(list.reduce((sum, x) => sum + x.delay.delay_minutes, 0) / list.length) : 0);
  const attention = all
    .filter(({ t, delay }) => t.status !== 'DELIVERED' && (delay.late || t.rider_offline))
    .sort((a, b) => b.delay.delay_minutes - a.delay.delay_minutes);
  return {
    hours, orders_checked: all.length, orders_late: late.length, average_delay_minutes: average(late),
    categories: DELAY_CATEGORIES.map((category) => {
      const list = late.filter((x) => x.delay.category === category);
      return { category, count: list.length, average_delay_minutes: average(list) };
    }).filter((c) => c.count > 0).sort((a, b) => b.count - a.count),
    needs_attention_count: attention.length,
    needs_attention: attention.slice(0, MAX_ATTENTION).map(({ t, delay }) => ({
      order_id: t.order_id, restaurant_id: t.restaurant_id, status: t.status, category: delay.category,
      delay_minutes: round(delay.delay_minutes), rider_offline: t.rider_offline, placed_at: t.placed_at.toISOString(),
    })),
  };
}
