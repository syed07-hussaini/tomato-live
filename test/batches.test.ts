import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { closeLeftBehind, leftBehind, planRoute } from '../src/batches.ts';
import { config } from '../src/config.ts';
import { pool } from '../src/db.ts';
import { handleJob } from '../src/dispatch-queue.ts';
import { etaSeconds, sharedEtaSeconds, travelSeconds } from '../src/eta.ts';
import { expireOffer } from '../src/offers.ts';
import { savePings } from '../src/rider-locations.ts';
import { createTracker, readTracking, type TrackingMessage } from '../src/tracking.ts';
import { startApp, wrongLoads, type Person } from './helpers.ts';

// Its own Redis database: the worker started by another test file must not dispatch these orders.
vi.hoisted(() => { const url = new URL(process.env.REDIS_URL!); url.pathname = '/8'; process.env.REDIS_URL = url.href; });

let t: Awaited<ReturnType<typeof startApp>>;
const defaults = { ...config };
const deadlocks = async () => Number((await pool.query('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()')).rows[0].deadlocks);
let deadlocksBefore = 0;
beforeAll(async () => { t = await startApp(); deadlocksBefore = await deadlocks(); });
afterAll(() => t.stop());

/** Batches that break a rule: not two different orders, or an accepted order that belongs to somebody else. */
const invalidBatches = async () => (await pool.query(
  `SELECT f.batch_id FROM offers f JOIN orders o ON o.id = f.order_id WHERE f.batch_id IS NOT NULL GROUP BY f.batch_id
   HAVING count(*) <> 2 OR count(DISTINCT f.order_id) <> 2 OR count(DISTINCT f.rider_id) <> 1
       OR bool_or(f.status = 'ACCEPTED' AND o.rider_id IS DISTINCT FROM f.rider_id)`)).rows;
afterEach(async () => {
  Object.assign(config, defaults);
  vi.restoreAllMocks();
  expect(await wrongLoads()).toEqual([]);
  expect(await invalidBatches()).toEqual([]);
});

type Shop = Person & { customer: Person; lat: number; lng: number };
async function shop(near = { lat: -20 - Math.random() * 30, lng: 60 + Math.random() * 30 }): Promise<Shop> { // the Indian Ocean
  const { restaurants: [r], customers: [c] } = await t.actors({ restaurants: 1, customers: 1, near });
  const { rows: [at] } = await pool.query('SELECT lat, lng FROM users WHERE id = $1', [r!.id]);
  return { ...r!, customer: c!, lat: at.lat, lng: at.lng };
}
const place = (s: { lat: number; lng: number }, meters: number, east = 0) =>
  ({ lat: s.lat + meters / 111_195, lng: s.lng + east / 111_195 / Math.cos((s.lat * Math.PI) / 180) });
async function ridersAt(s: Shop, meters: number[], capacity = 2): Promise<Person[]> {
  const { riders } = await t.actors({ riders: meters.length, rider_capacity: capacity });
  await savePings(riders.map((r, i) => ({ riderId: r.id, ...place(s, meters[i]!) })));
  return riders;
}
const move = (id: string, status: string, who: Person) => t.call('POST', `/api/orders/${id}/status`, who, { status });
/** A READY order for a customer this far north (and east) of the restaurant. */
async function ready(s: Shop, north: number, east = 0): Promise<string> {
  const { body: { id } } = await t.call('POST', '/api/orders', s.customer,
    { restaurant_id: s.id, items: [{ name: 'Dosa', price: 80 }], drop: place(s, north, east) }, { 'idempotency-key': crypto.randomUUID() });
  await pool.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [id]);
  await move(id, 'ACCEPTED', s);
  expect((await move(id, 'READY', s)).status).toBe(200);
  return id;
}
const dispatch = (orderId: string) => handleJob({ orderId }); // what the worker does
type Offer = { id: string; rider_id: string; status: string; batch_id: string | null; batch_position: number | null };
const offers = async (orderId: string) => (await pool.query<Offer>(
  'SELECT id, rider_id, status, batch_id, batch_position FROM offers WHERE order_id = $1 ORDER BY created_at', [orderId])).rows;
const lastOffer = async (orderId: string) => (await offers(orderId)).at(-1)!;
const answer = (r: Person, offerId: string, what: 'accept' | 'reject') => t.call('POST', `/api/riders/${r.id}/offers/${offerId}/${what}`, r);
const batchesOf = async (r: Person) => (await t.call('GET', `/api/riders/${r.id}/batches`, r)).body.batches as
  { batch_id: string; orders: { offer_id: string; order_id: string; status: string }[] }[];
const takeBatch = (r: Person, batchId: string) => t.call('POST', `/api/riders/${r.id}/batches/${batchId}/accept`, r);
const load = async (r: Person) => (await pool.query('SELECT load FROM riders WHERE user_id = $1', [r.id])).rows[0].load as number;
const row = async (id: string) => (await pool.query('SELECT status, rider_id, version, updated_at FROM orders WHERE id = $1', [id])).rows[0];
const runOut = (offerId: string) => pool.query(`UPDATE offers SET expires_at = clock_timestamp() - interval '1 ms' WHERE id = $1`, [offerId]);
const times = <T>(n: number, f: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => f(i)));

/** Two waiting orders in the same direction, offered to one rider. */
async function pair(riderMeters = [100]) {
  const s = await shop();
  const riders = await ridersAt(s, riderMeters);
  const near = await ready(s, 1000);
  const far = await ready(s, 1200);
  expect(await dispatch(far)).toBe('BATCHED');
  return { s, rider: riders[0]!, riders, near, far, batchId: (await lastOffer(near)).batch_id! };
}
/** A rider who has accepted order a and not collected it. */
async function holding(riderMeters = 100, capacity = 2) {
  const s = await shop();
  const [rider] = await ridersAt(s, [riderMeters], capacity);
  const a = await ready(s, 1000);
  expect(await dispatch(a)).toBe('OFFERED');
  expect((await answer(rider!, (await lastOffer(a)).id, 'accept')).status).toBe(200);
  return { s, rider: rider!, a };
}
/** ...and a second order offered to travel with it. */
async function join() {
  const h = await holding();
  const before = await row(h.a);
  const b = await ready(h.s, 1200);
  expect(await dispatch(b)).toBe('BATCHED');
  return { ...h, b, before, offer: await lastOffer(b) };
}

// --- Which orders fit together ---

const o = { lat: 0, lng: 0 };
const route = (restaurantB: number, dropA: [number, number], dropB: [number, number], rider = place(o, 100)) => {
  const make = (id: string, r: number, d: [number, number]) => {
    const restaurant = place(o, r); const drop = place(o, ...d);
    return { id, restaurant, drop, direct: etaSeconds(rider, restaurant, drop, false) };
  };
  return planRoute(rider, make('a', 0, dropA), make('b', restaurantB, dropB));
};
test('ROUTE: same direction fits, the nearer customer first; opposite directions do not', () => {
  expect(route(0, [1000, 0], [1200, 0])!.first.id).toBe('a');
  expect(route(0, [1200, 0], [1000, 0])!.first.id).toBe('b');
  expect(route(0, [1000, 0], [1000, 0])).not.toBeNull(); // neighbours
  expect(route(0, [1000, 0], [-1000, 0])).toBeNull();
  // So close to the restaurant that nobody would wait too long, but still two trips in opposite directions.
  expect(route(0, [100, 0], [-100, 0])).toBeNull();
  expect(route(0, [100, 0], [120, 0])).not.toBeNull();
});
test('ROUTE: nobody waits more than the limit, exactly', () => {
  // Both live 2 km away: the second waits for one handover (120 s) and the way between the two homes.
  const apart = (seconds: number) => { const m = (seconds * 5.5556) / 1.3 / 2; return route(0, [Math.sqrt(4e6 - m * m), -m], [Math.sqrt(4e6 - m * m), m]); };
  expect(apart(58)!.delay).toBeCloseTo(178, -1);
  expect(apart(62)).toBeNull();
  config.BATCH_MAX_DELAY_MINUTES = 4;
  expect(apart(62)).not.toBeNull();
});
test('ROUTE: a second restaurant costs too much time with the default limit, and is possible with a higher one', () => {
  expect(route(300, [2000, 0], [2100, 0])).toBeNull();
  config.BATCH_MAX_DELAY_MINUTES = 8;
  expect(route(300, [2000, 0], [2100, 0])).not.toBeNull();
});

// --- Pair ---

test('PAIR: both offers go to the nearest rider, and look like normal offers to the evaluator', async () => {
  const p = await pair([100, 400]);
  const { body } = await t.call('GET', `/api/riders/${p.rider.id}/offers`, p.rider);
  expect(body.offers).toHaveLength(2);
  for (const x of body.offers) expect(Object.keys(x).sort()).toEqual(['offer_id', 'order_id']);
  expect(await load(p.rider)).toBe(2);
  const [batch] = await batchesOf(p.rider);
  expect(batch!.orders.map((x) => x.order_id)).toEqual([p.near, p.far]); // delivery order
  expect(await batchesOf(p.riders[1]!)).toEqual([]);
});

test('PAIR: accepting the batch 20 times at once assigns both orders once', async () => {
  const p = await pair();
  const results = await times(20, () => takeBatch(p.rider, p.batchId));
  for (const r of results) expect(r).toEqual({ ...results[0], status: 200 });
  for (const id of [p.near, p.far]) expect(await row(id)).toMatchObject({ status: 'READY', rider_id: p.rider.id });
  expect(await load(p.rider)).toBe(2);
  for (const id of [p.near, p.far]) {
    expect((await move(id, 'PICKED_UP', p.rider)).status).toBe(200);
  }
  for (const id of [p.near, p.far]) expect((await move(id, 'DELIVERED', p.rider)).status).toBe(200);
  expect(await load(p.rider)).toBe(0);
});

test('PAIR: the existing endpoints answer each offer by itself', async () => {
  const p = await pair([100, 400]);
  expect((await answer(p.rider, (await lastOffer(p.near)).id, 'accept')).status).toBe(200);
  expect((await answer(p.rider, (await lastOffer(p.far)).id, 'reject')).status).toBe(200);
  expect(await row(p.near)).toMatchObject({ rider_id: p.rider.id });
  expect(await load(p.rider)).toBe(1);
  expect(await dispatch(p.far)).toBe('OFFERED'); // alone now, and to somebody else
  expect(await lastOffer(p.far)).toMatchObject({ rider_id: p.riders[1]!.id, batch_id: null });
  expect((await takeBatch(p.rider, p.batchId)).code).toBe('BATCH_NOT_AVAILABLE');
});

test('PAIR: all or nothing when one order is gone', async () => {
  const p = await pair();
  expect((await move(p.far, 'CANCELLED', t.admin)).status).toBe(200);
  expect((await takeBatch(p.rider, p.batchId)).code).toBe('BATCH_NOT_AVAILABLE');
  expect(await row(p.near)).toMatchObject({ rider_id: null });
  expect(await load(p.rider)).toBe(1);
  expect((await answer(p.rider, (await lastOffer(p.near)).id, 'accept')).status).toBe(200);
});

test('PAIR: after 30 seconds both slots are free and neither order is batched again', async () => {
  const p = await pair([100, 400]);
  for (const id of [p.near, p.far]) await runOut((await lastOffer(id)).id);
  expect((await takeBatch(p.rider, p.batchId)).code).toBe('BATCH_NOT_AVAILABLE');
  for (const id of [p.near, p.far]) expect(await expireOffer((await lastOffer(id)).id)).toBe(id);
  expect(await load(p.rider)).toBe(0);
  for (const id of [p.near, p.far]) expect(await dispatch(id)).toBe('OFFERED'); // both free again, and still not a pair
  for (const id of [p.near, p.far]) expect(await lastOffer(id)).toMatchObject({ rider_id: p.riders[1]!.id, batch_id: null });
});

// --- Join ---

test('JOIN: the new order is offered to the rider; the accepted order is not touched', async () => {
  const j = await join();
  expect(j.offer).toMatchObject({ rider_id: j.rider.id, status: 'PENDING' });
  expect(await row(j.a)).toEqual(j.before);
  expect(await lastOffer(j.a)).toMatchObject({ status: 'ACCEPTED', batch_id: j.offer.batch_id });
  expect(await load(j.rider)).toBe(2);
  const results = await times(20, () => answer(j.rider, j.offer.id, 'accept'));
  for (const r of results) expect(r).toEqual({ ...results[0], status: 200 });
  expect(await row(j.b)).toMatchObject({ status: 'READY', rider_id: j.rider.id });
  expect(await row(j.a)).toEqual(j.before);
  expect(await load(j.rider)).toBe(2);
});

test('JOIN: accepting the batch works too', async () => {
  const j = await join();
  expect((await batchesOf(j.rider))[0]!.orders.map((x) => x.status)).toEqual(['ACCEPTED', 'PENDING']);
  expect((await takeBatch(j.rider, j.offer.batch_id!)).status).toBe(200);
  expect(await row(j.b)).toMatchObject({ rider_id: j.rider.id });
  expect(await row(j.a)).toEqual(j.before);
});

test('JOIN rejected: only the new order looks for another rider, and the cooldown holds', async () => {
  const j = await join();
  expect((await answer(j.rider, j.offer.id, 'reject')).status).toBe(200);
  expect(await row(j.a)).toEqual(j.before);
  expect(await load(j.rider)).toBe(1);
  expect(await dispatch(j.b)).toBe('NO_RIDER'); // the same rider is not asked again for 60 seconds
  const [other] = await ridersAt(j.s, [600]);
  expect(await dispatch(j.b)).toBe('OFFERED');
  expect(await lastOffer(j.b)).toMatchObject({ rider_id: other!.id, batch_id: null });
});

test('JOIN timed out: the accepted order stays, a late accept is refused', async () => {
  const j = await join();
  await runOut(j.offer.id);
  expect((await answer(j.rider, j.offer.id, 'accept')).code).toBe('OFFER_EXPIRED');
  expect(await expireOffer(j.offer.id)).toBe(j.b);
  expect((await answer(j.rider, j.offer.id, 'accept')).code).toBe('OFFER_EXPIRED');
  expect(await row(j.a)).toEqual(j.before);
  expect(await load(j.rider)).toBe(1);
});

test.each([['new', false], ['new', true], ['accepted', false], ['accepted', true]] as const)(
  'JOIN: cancelling the %s order frees only its slot (second one accepted: %s)', async (which, accepted) => {
    const j = await join();
    if (accepted) await answer(j.rider, j.offer.id, 'accept');
    const [gone, stays] = which === 'new' ? [j.b, j.a] : [j.a, j.b];
    expect((await move(gone, 'CANCELLED', t.admin)).status).toBe(200);
    expect(await load(j.rider)).toBe(1);
    if (which === 'accepted' && !accepted) expect((await answer(j.rider, j.offer.id, 'accept')).status).toBe(200);
    expect(await row(stays)).toMatchObject({ status: 'READY', rider_id: j.rider.id });
    expect((await move(stays, 'PICKED_UP', j.rider)).status).toBe(200);
    expect((await move(stays, 'DELIVERED', j.rider)).status).toBe(200);
    expect(await load(j.rider)).toBe(0);
  });

test('JOIN needs an accepted, uncollected order and a free slot', async () => {
  const s = await shop(); // the first order is only offered
  await ridersAt(s, [100]);
  await dispatch(await ready(s, 1000));
  expect(await dispatch(await ready(s, 1200))).toBe('OFFERED');

  const collected = await holding();
  await move(collected.a, 'PICKED_UP', collected.rider);
  expect(await dispatch(await ready(collected.s, 1200))).toBe('OFFERED');

  const small = await holding(100, 1);
  expect(await dispatch(await ready(small.s, 1200))).toBe('NO_RIDER');

  const big = await holding(100, 3); // already has two orders in different directions
  const second = await ready(big.s, -1000);
  await dispatch(second);
  await answer(big.rider, (await lastOffer(second)).id, 'accept');
  expect(await dispatch(await ready(big.s, 1200))).toBe('OFFERED');
});

test('JOIN: 20 orders at once for one rider: one gets the slot', async () => {
  const h = await holding();
  const ids = await times(20, () => ready(h.s, 1200));
  await times(20, (i) => dispatch(ids[i]!));
  const live = (await pool.query(`SELECT count(*)::int AS n FROM offers WHERE rider_id = $1 AND status = 'PENDING'`, [h.rider.id])).rows[0].n;
  expect(live).toBe(1);
  expect(await load(h.rider)).toBe(2);
});

test('JOIN: a rider who gets another offer in the same moment is not given a third order on the route', async () => {
  const h = await holding(100, 3);
  const [b, c] = [await ready(h.s, 1200), await ready(h.s, -1000)];
  const tx = await pool.connect(); // what offerTo() does for order c, not committed yet
  await tx.query('BEGIN');
  await tx.query(`INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1, $2, now() + interval '30 seconds')`, [c, h.rider.id]);
  await tx.query('UPDATE riders SET load = load + 1 WHERE user_id = $1', [h.rider.id]);
  const waiting = dispatch(b); // has seen load 1, now waits for the rider
  await new Promise((done) => setTimeout(done, 200));
  await tx.query('COMMIT');
  tx.release();
  expect(await waiting).toBe('OFFERED');
  expect((await lastOffer(b)).batch_id).toBeNull();
  expect(await load(h.rider)).toBe(3);
});

// --- No turning back ---

test('COLLECTED: leaving with the first order closes the open offer, frees the slot and finds another rider', async () => {
  const j = await join();
  const [other] = await ridersAt(j.s, [600]);
  expect((await move(j.a, 'PICKED_UP', j.rider)).status).toBe(200);
  expect(await lastOffer(j.b)).toMatchObject({ status: 'CANCELLED' });
  expect(await load(j.rider)).toBe(1);
  expect((await t.call('GET', `/api/riders/${j.rider.id}/offers`, j.rider)).body.offers).toEqual([]);
  expect((await answer(j.rider, j.offer.id, 'accept')).code).toBe('OFFER_CANCELLED');
  expect(await dispatch(j.b)).toBe('OFFERED');
  expect(await lastOffer(j.b)).toMatchObject({ rider_id: other!.id, batch_id: null });
  expect((await move(j.a, 'DELIVERED', j.rider)).status).toBe(200);
  expect(await load(j.rider)).toBe(0);
});

test('COLLECTED: if the API dies right after the pickup, the offer cannot be accepted and the sweep closes it', async () => {
  const j = await join();
  await pool.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`, [j.a]); // saved, and nothing after it ran
  expect((await answer(j.rider, j.offer.id, 'accept')).code).toBe('OFFER_CANCELLED');
  expect((await takeBatch(j.rider, j.offer.batch_id!)).code).toBe('BATCH_NOT_AVAILABLE');
  expect(await leftBehind()).toContain(j.offer.id);
  expect((await times(5, () => closeLeftBehind(j.offer.id))).filter(Boolean)).toEqual([j.b]); // once
  expect(await load(j.rider)).toBe(1);
  expect(await leftBehind()).not.toContain(j.offer.id);
});

test('COLLECTED: an accept that waited for the pickup to finish is refused', async () => {
  const j = await join();
  const tx = await pool.connect();
  await tx.query('BEGIN');
  await tx.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`, [j.a]);
  const waiting = answer(j.rider, j.offer.id, 'accept');
  await new Promise((done) => setTimeout(done, 150));
  await tx.query('COMMIT');
  tx.release();
  expect((await waiting).code).toBe('OFFER_CANCELLED');
  await closeLeftBehind(j.offer.id);
});

test('RACE: pickup against accept: the second order is taken or released, never something in between', async () => {
  const outcomes = await times(12, async (i) => {
    const j = await join();
    const [picked, accepted] = await Promise.all([
      move(j.a, 'PICKED_UP', j.rider), i % 2 ? answer(j.rider, j.offer.id, 'accept') : takeBatch(j.rider, j.offer.batch_id!)]);
    expect(picked.status).toBe(200);
    const taken = accepted.status === 200;
    expect((await lastOffer(j.b)).status).toBe(taken ? 'ACCEPTED' : 'CANCELLED');
    expect(await row(j.b)).toMatchObject({ rider_id: taken ? j.rider.id : null });
    expect(await load(j.rider)).toBe(taken ? 2 : 1);
    return taken;
  });
  expect(outcomes).toHaveLength(12);
});

// --- Nearest rider ---

test('NEAREST: a closer free rider always comes first, whatever could be batched', async () => {
  const h = await holding(300);
  const [closer] = await ridersAt(h.s, [100]);
  const b = await ready(h.s, 1200);
  expect(await dispatch(b)).toBe('OFFERED');
  expect(await lastOffer(b)).toMatchObject({ rider_id: closer!.id, batch_id: null });
});
test('NEAREST: with a limit of 60 seconds, 47 seconds further is allowed and 70 is not', async () => {
  config.BATCH_MAX_EXTRA_PICKUP_SECONDS = 60;
  for (const [meters, result] of [[300, 'BATCHED'], [400, 'OFFERED']] as const) {
    expect(travelSeconds(meters - 100) < 60).toBe(result === 'BATCHED');
    const h = await holding(meters);
    await ridersAt(h.s, [100]);
    expect(await dispatch(await ready(h.s, 1200))).toBe(result);
  }
});
test('NEAREST: a pair is not made for a rider who already carries something', async () => {
  const h = await holding();
  await ready(h.s, -1000);
  expect(await dispatch(await ready(h.s, -1200))).toBe('OFFERED');
});

// --- Workers at the same time, failures, switching off ---

test('20 workers on the same two orders: one live offer each', async () => {
  for (let round = 0; round < 4; round++) {
    const s = await shop();
    await ridersAt(s, [100, 200, 300]);
    const ids = [await ready(s, 1000), await ready(s, 1200)];
    await times(20, (i) => dispatch(ids[i % 2]!));
    for (const id of ids) expect((await offers(id)).filter((x) => x.status === 'PENDING')).toHaveLength(1);
  }
});

test('STRESS: offers, answers, pickups and cancellations all at once, without deadlock', async () => {
  const s = await shop();
  const riders = await ridersAt(s, [100, 110, 120, 130, 140]);
  const ids = await times(24, (i) => ready(s, 1000 + i * 10));
  const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];
  await times(24, async (i) => {
    for (let step = 0; step < 14; step++) {
      const rider = pick(riders)!;
      const open = (await t.call('GET', `/api/riders/${rider.id}/offers`, rider)).body.offers as { offer_id: string }[];
      const batch = pick(await batchesOf(rider));
      const mine = pick((await pool.query(`SELECT id, status FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`, [rider.id])).rows);
      const action = Math.random();
      const r = action < 0.4 ? await dispatch(ids[(i + step) % 24]!)
        : action < 0.5 && batch ? await takeBatch(rider, batch.batch_id)
        : action < 0.65 && open[0] ? await answer(rider, pick(open)!.offer_id, 'accept')
        : action < 0.75 && open[0] ? await answer(rider, pick(open)!.offer_id, 'reject')
        : action < 0.8 ? await move(ids[i]!, 'CANCELLED', t.admin)
        : mine ? await move(mine.id, mine.status === 'READY' ? 'PICKED_UP' : 'DELIVERED', rider) : null;
      if (r && typeof r === 'object') expect(r.status).toBeLessThan(500);
    }
  });
  expect((await pool.query(`SELECT count(*)::int AS n FROM offers WHERE order_id = ANY($1::uuid[]) AND batch_id IS NOT NULL`, [ids])).rows[0].n).toBeGreaterThan(0);
  await new Promise((done) => setTimeout(done, 1100)); // statistics are published about once a second
  expect(await deadlocks()).toBe(deadlocksBefore);
});

test('SWITCHED OFF: no new batches; open and accepted ones finish normally', async () => {
  const [open, late, taken, joined] = [await pair(), await pair(), await pair(), await join()];
  await takeBatch(taken.rider, taken.batchId);
  config.BATCHING = false;

  const s = await shop();
  await ridersAt(s, [100]);
  await ready(s, 1000);
  expect(await dispatch(await ready(s, 1200))).toBe('OFFERED');

  expect((await takeBatch(open.rider, open.batchId)).status).toBe(200);
  for (const id of [late.near, late.far]) { const x = await lastOffer(id); await runOut(x.id); expect(await expireOffer(x.id)).toBe(id); }
  expect(await load(late.rider)).toBe(0);
  for (const id of [taken.near, taken.far]) { await move(id, 'PICKED_UP', taken.rider); }
  for (const id of [taken.near, taken.far]) expect((await move(id, 'DELIVERED', taken.rider)).status).toBe(200);
  expect(await load(taken.rider)).toBe(0);
  await move(joined.a, 'PICKED_UP', joined.rider); // the no-turning-back rule still holds
  expect(await lastOffer(joined.b)).toMatchObject({ status: 'CANCELLED' });
});

test('if batching itself fails, the order is dispatched normally', async () => {
  const s = await shop();
  const [rider] = await ridersAt(s, [100]);
  await ready(s, 1000);
  const id = await ready(s, 1200);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(pool, 'query').mockImplementationOnce(() => Promise.reject(new Error('no such column')) as never);
  expect(await dispatch(id)).toBe('OFFERED');
  expect(await lastOffer(id)).toMatchObject({ rider_id: rider!.id, batch_id: null });
});

test('the database refuses a third order and a second rider in a batch', async () => {
  const p = await pair([100, 400]);
  const id = await ready(p.s, 1300);
  const add = (rider: Person, position: number) => pool.query(
    `INSERT INTO offers (order_id, rider_id, status, responded_at, expires_at, batch_id, batch_position) VALUES ($1, $2, 'EXPIRED', now(), now(), $3, $4)`,
    [id, rider.id, p.batchId, position]);
  await expect(add(p.rider, 1)).rejects.toThrow('two_offers_per_batch');
  await expect(add(p.rider, 3)).rejects.toThrow('batch_position');
  await expect(add(p.riders[1]!, 1)).rejects.toThrow(/one_rider_per_batch|two_offers_per_batch/);
});

test('only the rider of a batch may see or take it', async () => {
  const p = await pair([100, 400]);
  expect((await t.call('GET', `/api/riders/${p.rider.id}/batches`, p.riders[1]!)).status).toBe(403);
  expect((await t.call('POST', `/api/riders/${p.rider.id}/batches/${p.batchId}/accept`, p.riders[1]!)).status).toBe(403);
  expect((await takeBatch(p.riders[1]!, p.batchId)).code).toBe('BATCH_NOT_FOUND');
  expect((await t.call('GET', `/api/riders/${p.rider.id}/batches`, p.s.customer)).status).toBe(403);
});

// --- ETA and tracking ---

test('ETA: one order gives the same number as before; the second customer waits for the first stop', () => {
  const rider = place(o, 500); const drop = place(o, 0, 1000); const next = place(o, 0, 1200);
  for (const pickedUp of [true, false]) expect(sharedEtaSeconds(rider, [{ restaurant: o, drop, pickedUp }])).toEqual([etaSeconds(rider, o, drop, pickedUp)]);
  const [first, second] = sharedEtaSeconds(rider, [{ restaurant: o, drop, pickedUp: false }, { restaurant: o, drop: next, pickedUp: false }]) as [number, number];
  expect(first).toBe(etaSeconds(rider, o, drop, false)); // same counter: one pickup stop
  expect(second - first).toBe(Math.round(120 + travelSeconds(200)));
  const two = sharedEtaSeconds(rider, [{ restaurant: o, drop, pickedUp: false }, { restaurant: place(o, 300), drop: next, pickedUp: false }]);
  expect(two[0]).toBeGreaterThan(first + 100); // a second counter
});

test('TRACKING: an offer changes nothing, an accept does, and a delivery updates the other customer at once', async () => {
  const j = await join(); // a lives nearer, so a is first and b second
  const alone = (await readTracking(j.a)).eta_seconds!;
  await answer(j.rider, j.offer.id, 'accept');
  const [a, b] = [await readTracking(j.a), await readTracking(j.b)];
  expect(a.eta_seconds).toBe(alone);
  expect(b.eta_seconds! - a.eta_seconds!).toBe(Math.round(120 + travelSeconds(200)));
  expect(JSON.stringify(b)).not.toContain(j.a); // nothing about the other order
  expect(Object.keys(b).sort()).toEqual(['eta_at', 'eta_seconds', 'order_id', 'rider_id', 'rider_location', 'sent_at', 'status', 'type']);

  for (const id of [j.a, j.b]) await move(id, 'PICKED_UP', j.rider);
  const tracker = createTracker();
  const seen: TrackingMessage[] = [];
  const leave = await tracker.join(j.b, { send: (m) => { seen.push(m); }, end: () => {} });
  const before = seen.at(-1)!.eta_seconds!;
  await move(j.a, 'DELIVERED', j.rider);
  await vi.waitFor(() => expect(seen.length).toBeGreaterThan(1), { timeout: 3000 });
  expect(seen.at(-1)).toMatchObject({ order_id: j.b, status: 'PICKED_UP' });
  expect(before - seen.at(-1)!.eta_seconds!).toBeGreaterThan(110); // the handover to the first customer is over
  leave();
  tracker.stop();
});
