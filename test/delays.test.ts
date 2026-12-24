import { afterAll, beforeAll, expect, test } from 'vitest';
import { pool } from '../src/db.ts';
import { classify, type Timeline } from '../src/delays.ts';
import { startApp, type Person } from './helpers.ts';

const now = new Date('2026-12-24T12:00:00Z');
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const order = (t: Partial<Timeline>): Timeline => ({
  order_id: 'o', restaurant_id: 'r', rider_id: null, status: 'PLACED', now, placed_at: ago(1), paid_at: null, accepted_at: null, ready_at: null,
  assigned_at: null, picked_up_at: null, delivered_at: null, unanswered_offers: 0, road_estimate_minutes: 10, rider_offline: false, ...t,
});

test.each<[string, Partial<Timeline>, string, number]>([
  ['nothing is late', {}, 'NOT_LATE', 0],
  ['exactly at the limit is not late', { placed_at: ago(5) }, 'NOT_LATE', 0],
  ['no payment for 9 minutes', { placed_at: ago(9) }, 'AWAITING_PAYMENT', 4],
  ['paid, but the restaurant does not answer', { placed_at: ago(13), paid_at: ago(12) }, 'RESTAURANT_SLOW_TO_ACCEPT', 7],
  ['the kitchen is slow', { status: 'ACCEPTED', placed_at: ago(33), paid_at: ago(32), accepted_at: ago(30) }, 'KITCHEN_SLOW', 10],
  ['nobody to ask', { status: 'READY', placed_at: ago(20), paid_at: ago(20), accepted_at: ago(19), ready_at: ago(8) }, 'NO_RIDER_AVAILABLE', 5],
  ['one refusal is not yet "declined"', { status: 'READY', placed_at: ago(20), paid_at: ago(20), accepted_at: ago(19), ready_at: ago(8), unanswered_offers: 1 }, 'NO_RIDER_AVAILABLE', 5],
  ['two did not take it', { status: 'READY', placed_at: ago(20), paid_at: ago(20), accepted_at: ago(19), ready_at: ago(8), unanswered_offers: 2 }, 'RIDERS_DECLINED', 5],
  ['the rider does not collect', { status: 'READY', rider_id: 'x', placed_at: ago(30), paid_at: ago(30), accepted_at: ago(29), ready_at: ago(15), assigned_at: ago(14) }, 'RIDER_SLOW_TO_PICK_UP', 4],
  ['the same, with a silent rider', { status: 'READY', rider_id: 'x', placed_at: ago(30), paid_at: ago(30), accepted_at: ago(29), ready_at: ago(15), assigned_at: ago(14), rider_offline: true }, 'RIDER_OFFLINE', 4],
  ['far longer on the road than estimated', { status: 'PICKED_UP', rider_id: 'x', placed_at: ago(40), paid_at: ago(40), accepted_at: ago(39), ready_at: ago(28), assigned_at: ago(27), picked_up_at: ago(25) }, 'RIDER_SLOW_ON_ROAD', 5],
  ['a silent rider who is on time is not late', { status: 'PICKED_UP', rider_id: 'x', placed_at: ago(9), paid_at: ago(9), accepted_at: ago(8), ready_at: ago(6), assigned_at: ago(5), picked_up_at: ago(4), rider_offline: true }, 'NOT_LATE', 0],
  ['late in total, every step fine', { status: 'PICKED_UP', rider_id: 'x', placed_at: ago(50), paid_at: ago(46), accepted_at: ago(42), ready_at: ago(23), assigned_at: ago(21), picked_up_at: ago(12) }, 'UNKNOWN', 5],
  ['late, but the timestamps are missing', { status: 'PICKED_UP', rider_id: 'x', placed_at: ago(60) }, 'UNKNOWN', 15],
  ['cancelled orders are never late', { status: 'CANCELLED', placed_at: ago(500) }, 'NOT_LATE', 0],
])('%s', (_name, timeline, category, delay) => {
  const d = classify(order(timeline));
  expect(d.category).toBe(category);
  expect(d.delay_minutes).toBeCloseTo(delay, 5);
  expect(d.late).toBe(category !== 'NOT_LATE');
  expect(d.supported[0]).toBe(category);
});

test('several causes: the biggest one first, all of them supported, and the delays add up', () => {
  const d = classify(order({ status: 'READY', placed_at: ago(60), paid_at: ago(59), accepted_at: ago(57), ready_at: ago(35) }));
  expect(d.supported).toEqual(['NO_RIDER_AVAILABLE', 'KITCHEN_SLOW']);
  expect(d.delay_minutes).toBeCloseTo(32 + 2, 5);
});

let t: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => { t = await startApp(); });
afterAll(() => t.stop());
const report = (who: Person | null, query = '') => t.call('GET', `/api/ops/delays${query}`, who);

test('ops report: counts, averages and attention list, for the right people only', async () => {
  const { restaurants: [mine, other, idle], customers: [customer], riders: [rider] } = await t.actors({ restaurants: 3, customers: 1, riders: 1 });
  const add = async (r: Person, minutesAgo: number, status = 'PLACED') => {
    const { body } = await t.call('POST', '/api/orders', customer!, { restaurant_id: r.id, items: [{ name: 'Vada', price: 30 }] }, { 'idempotency-key': crypto.randomUUID() });
    await pool.query(`UPDATE orders SET created_at = now() - make_interval(mins => $2), status = $3 WHERE id = $1`, [body.id, minutesAgo, status]);
    return body.id as string;
  };
  const worst = await add(mine!, 25);
  const second = await add(mine!, 15);
  await add(mine!, 1);
  await add(mine!, 100, 'CANCELLED');
  await add(mine!, 60 * 30); // older than the 24 hours asked for
  const theirs = await add(other!, 35);

  const { status, body } = await report(mine!);
  expect(status).toBe(200);
  expect(body).toMatchObject({ hours: 24, orders_checked: 3, orders_late: 2, needs_attention_count: 2 });
  expect(body.average_delay_minutes).toBeCloseTo(15, 0); // (20 + 10) / 2
  expect(body.categories).toHaveLength(1);
  expect(body.categories[0]).toMatchObject({ category: 'AWAITING_PAYMENT', count: 2 });
  expect(body.needs_attention.map((o: any) => o.order_id)).toEqual([worst, second]);
  expect((await report(mine!, '?hours=48')).body.orders_checked).toBe(4);

  expect((await report(other!)).body.needs_attention.map((o: any) => o.order_id)).toEqual([theirs]);
  expect((await report(idle!)).body).toMatchObject({ orders_checked: 0, orders_late: 0, average_delay_minutes: 0, categories: [], needs_attention: [] });
  const everything = (await report(t.admin)).body;
  expect(everything.orders_late).toBeGreaterThanOrEqual(3);
  expect((await report(customer!)).status).toBe(403);
  expect((await report(rider!)).status).toBe(403);
  expect((await report(null)).status).toBe(401);
  expect((await report(t.admin, '?hours=0')).status).toBe(400);
});
