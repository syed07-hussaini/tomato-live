import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { config } from '../src/config.ts';
import { pool, readPool } from '../src/db.ts';
import { handleJob } from '../src/dispatch-queue.ts';
import { travelSeconds } from '../src/eta.ts';
import { candidatesFor, dispatchOrder, expireOffer } from '../src/offers.ts';
import { redis } from '../src/redis.ts';
import { savePings } from '../src/rider-locations.ts';
import { firstInLine } from '../src/surge.ts';
import { startApp, wrongLoads, type Person } from './helpers.ts';

// Its own Redis database: the worker started by another test file must not dispatch these orders.
vi.hoisted(() => { const url = new URL(process.env.REDIS_URL!); url.pathname = '/7'; process.env.REDIS_URL = url.href; });

let t: Awaited<ReturnType<typeof startApp>>;
const defaults = { ...config };
const deadlocks = async () => Number((await pool.query('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()')).rows[0].deadlocks);
let deadlocksBefore = 0;
let mine: string[] = []; // the orders of the current test
beforeAll(async () => { t = await startApp(); deadlocksBefore = await deadlocks(); });
afterAll(() => t.stop());

/** Every move an order made must be a legal one, and start where the last one ended. */
const illegalMoves = async () => (await pool.query(
  `SELECT * FROM (SELECT order_id, from_status, to_status, lag(to_status) OVER (PARTITION BY order_id ORDER BY id) AS before
                    FROM order_events WHERE order_id = ANY($1::uuid[])) e
    WHERE from_status IS DISTINCT FROM before OR (from_status IS NOT NULL AND (from_status, to_status) NOT IN (
      ('PLACED','ACCEPTED'), ('PLACED','CANCELLED'), ('ACCEPTED','READY'), ('ACCEPTED','CANCELLED'),
      ('READY','PICKED_UP'), ('READY','CANCELLED'), ('PICKED_UP','DELIVERED')))`, [mine])).rows;
const doubleOffers = async () => (await pool.query(
  `SELECT order_id FROM offers WHERE order_id = ANY($1::uuid[]) AND status IN ('PENDING', 'ACCEPTED') GROUP BY 1 HAVING count(*) > 1`, [mine])).rows;
afterEach(async () => {
  Object.assign(config, defaults);
  vi.restoreAllMocks();
  expect(await wrongLoads()).toEqual([]);
  expect(await doubleOffers()).toEqual([]);
  expect(await illegalMoves()).toEqual([]);
  // The worker of another test file would keep retrying the orders that still wait.
  await pool.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = ANY($1::uuid[]) AND status = 'READY' AND rider_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = orders.id AND f.status = 'PENDING')`, [mine]);
  mine = [];
});

type Place = { lat: number; lng: number };
type Shop = Person & Place & { customer: Person };
const somewhere = (): Place => ({ lat: -20 - Math.random() * 25, lng: -150 + Math.random() * 40 }); // the South Pacific
const place = (from: Place, north: number, east = 0): Place =>
  ({ lat: from.lat + north / 111_195, lng: from.lng + east / 111_195 / Math.cos((from.lat * Math.PI) / 180) });
async function shopAt(at: Place): Promise<Shop> {
  const { restaurants: [r], customers: [c] } = await t.actors({ restaurants: 1, customers: 1, near: at });
  await pool.query('UPDATE users SET lat = $2, lng = $3 WHERE id = $1', [r!.id, at.lat, at.lng]);
  return { ...r!, ...at, customer: c! };
}
async function riderAt(at: Place, capacity = 1): Promise<Person> {
  const { riders: [r] } = await t.actors({ riders: 1, rider_capacity: capacity });
  await savePings([{ riderId: r!.id, ...at }]);
  return r!;
}
const move = (id: string, status: string, who: Person) => t.call('POST', `/api/orders/${id}/status`, who, { status });
async function ready(s: Shop, waitedSeconds = 0): Promise<string> {
  const { body: { id } } = await t.call('POST', '/api/orders', s.customer,
    { restaurant_id: s.id, items: [{ name: 'Dosa', price: 80 }], drop: place(s, 1000) }, { 'idempotency-key': crypto.randomUUID() });
  mine.push(id);
  await pool.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [id]);
  await move(id, 'ACCEPTED', s);
  expect((await move(id, 'READY', s)).status).toBe(200);
  if (waitedSeconds) await older([id], waitedSeconds);
  return id;
}
/** Lets time pass for these orders. */
const older = (ids: string[], seconds: number) => pool.query(
  `UPDATE order_events SET created_at = created_at - make_interval(secs => $2) WHERE order_id = ANY($1::uuid[]) AND to_status = 'READY'`, [ids, seconds]);
const dispatch = (orderId: string) => handleJob({ orderId }); // what the worker does
const live = async (orderId: string) => (await pool.query<{ id: string; rider_id: string; status: string }>(
  `SELECT id, rider_id, status FROM offers WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED')`, [orderId])).rows[0];
const answer = (r: Person, offerId: string, what: 'accept' | 'reject') => t.call('POST', `/api/riders/${r.id}/offers/${offerId}/${what}`, r);
const times = <T>(n: number, f: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => f(i)));

/** One free slot; an older order far from the rider and a newer one next to them. */
async function rush({ far = 4000, farWaited = 0, nearWaited = 0, capacity = 1 } = {}) {
  const at = somewhere();
  const [farShop, nearShop] = await Promise.all([shopAt(place(at, far)), shopAt(place(at, 100))]);
  const [farOrder, nearOrder] = await Promise.all([ready(farShop, farWaited), ready(nearShop, nearWaited)]);
  return { at, farShop, nearShop, farOrder, nearOrder, rider: await riderAt(at, capacity) };
}

// --- The rule ---

test('RUSH: the free rider goes to the close order, whichever order the worker looks at', async () => {
  for (const start of ['farOrder', 'nearOrder'] as const) {
    const r = await rush();
    await dispatch(r[start]);
    expect((await live(r.nearOrder))?.rider_id).toBe(r.rider.id);
    expect(await live(r.farOrder)).toBeUndefined();
  }
});

test('RUSH: one second of waiting is worth one second of travel, exactly', async () => {
  const worth = travelSeconds(4000) - travelSeconds(100);
  for (const [waited, first] of [[worth - 45, 'nearOrder'], [worth + 45, 'farOrder']] as const) {
    const r = await rush({ farWaited: waited });
    await dispatch(r.farOrder);
    expect((await live(r[first]))?.rider_id).toBe(r.rider.id);
  }
  config.SURGE_WAIT_WEIGHT = 2; // now half the wait is enough
  const r = await rush({ farWaited: worth / 2 + 25 });
  await dispatch(r.nearOrder);
  expect(await live(r.farOrder)).toBeDefined();
});

test('RUSH: for less than 30 seconds the order in hand keeps its turn', async () => {
  for (const [far, first] of [[200, 'farOrder'], [500, 'nearOrder']] as const) {
    const r = await rush({ far });
    expect(travelSeconds(far) - travelSeconds(100) < 28).toBe(first === 'farOrder');
    expect(await firstInLine(r.farOrder)).toBe(r[first]);
  }
});

test('NO SHORTAGE: with a slot for everyone the order in hand goes first, as always', async () => {
  const r = await rush({ capacity: 2 });
  expect(await firstInLine(r.farOrder)).toBe(r.farOrder);
  await dispatch(r.farOrder);
  expect((await live(r.farOrder))?.rider_id).toBe(r.rider.id);
  expect(await live(r.nearOrder)).toBeUndefined(); // nobody asked for it yet
});

test('CAPACITY: slots reserved by an open offer or an accepted order are not free', async () => {
  for (const accept of [false, true]) {
    const at = somewhere();
    const rider = await riderAt(at, 2);
    const held = await ready(await shopAt(place(at, -900)));
    await dispatch(held); // one of the two slots is reserved now
    if (accept) await answer(rider, (await live(held))!.id, 'accept');
    const [farOrder, nearOrder] = [await ready(await shopAt(place(at, 4000))), await ready(await shopAt(place(at, 100)))];
    expect(await firstInLine(farOrder)).toBe(nearOrder); // two orders, one slot
    // A second rider makes it enough again, unless that rider is full as well.
    const other = await riderAt(place(at, 4800), 1);
    expect(await firstInLine(nearOrder)).toBe(nearOrder);
    expect(await firstInLine(farOrder)).toBe(farOrder);
    await dispatch(farOrder);
    expect((await live(farOrder))!.rider_id).toBe(other.id); // the nearest rider, as before
  }
});

test('NO RIDERS: the order waits as before, and is offered as soon as one is there', async () => {
  const s = await shopAt(somewhere());
  const [a, b] = [await ready(s), await ready(s)];
  expect(await firstInLine(a)).toBeNull();
  expect(await dispatch(a)).toBe('NO_RIDER');
  await riderAt(s, 2);
  await dispatch(a);
  expect(await live(a)).toBeDefined();
  expect(await live(b)).toBeDefined(); // two orders of one restaurant and two slots: still a batch
});

test('OFFLINE riders are not supply', async () => {
  const r = await rush();
  const { riders: [silent] } = await t.actors({ riders: 1, rider_capacity: 5 });
  await savePings([{ riderId: silent!.id, ...r.at }]);
  expect(await firstInLine(r.farOrder)).toBe(r.farOrder);
  await redis.zadd('riders:seen', Date.now() - 61_000, silent!.id);
  expect(await firstInLine(r.farOrder)).toBe(r.nearOrder);
});

// --- M4 decides who gets an order ---

test('NEAREST RIDER: whichever order goes first, it gets exactly the rider normal dispatch would choose', async () => {
  let reordered = 0;
  for (let city = 0; city < 3; city++) {
    const at = somewhere();
    const shops = await times(9, () => shopAt(place(at, (Math.random() - 0.5) * 6000, (Math.random() - 0.5) * 6000)));
    const waiting = new Set(await times(9, (i) => ready(shops[i]!, Math.random() * 600)));
    const where = new Map([...waiting].map((id, i) => [id, shops[i]!]));
    await times(4, () => riderAt(place(at, (Math.random() - 0.5) * 4000, (Math.random() - 0.5) * 4000)));
    for (let step = 0; step < 4; step++) {
      const asked = [...waiting][0]!;
      const first = await firstInLine(asked);
      if (!first) break; // every rider in reach is busy
      if (first !== asked) reordered++;
      const [expected] = await candidatesFor(first, where.get(first)!);
      const [wanted] = await candidatesFor(asked, where.get(asked)!);
      expect(expected!.rider_id).toBe(wanted!.rider_id); // both compete for the same rider
      expect(await dispatchOrder(first)).toMatchObject({ riderId: expected!.rider_id });
      waiting.delete(first);
    }
  }
  expect(reordered).toBeGreaterThan(0);
});

test('NEAREST RIDER: a close order does not wait for this rider if another one is closer to it', async () => {
  const at = somewhere();
  const [a, b, c] = [await shopAt(place(at, 3000)), await shopAt(place(at, -1000)), await shopAt(place(at, -1100))];
  const [forA, forB, forC] = [await ready(a), await ready(b), await ready(c)];
  const rider = await riderAt(at); // 3000 m from a, 1000 m from b
  const other = await riderAt(place(at, -1050)); // next to b and c
  expect(await firstInLine(forA)).toBe(forA); // three orders, two slots, but b and c want the other rider
  await dispatch(forA);
  expect((await live(forA))!.rider_id).toBe(rider.id);
  await dispatch(forB);
  expect([(await live(forB))?.rider_id, (await live(forC))?.rider_id]).toContain(other.id);
});

test('REFUSED: an order its rider has just refused does not stand in the way of others', async () => {
  const r = await rush();
  await dispatch(r.nearOrder);
  expect((await answer(r.rider, (await live(r.nearOrder))!.id, 'reject')).status).toBe(200);
  expect(await firstInLine(r.farOrder)).toBe(r.farOrder);
  expect(await dispatch(r.farOrder)).toBe('OFFERED');
  expect((await live(r.farOrder))!.rider_id).toBe(r.rider.id);
});

// --- Nobody waits forever ---

test('STARVATION: with new close orders arriving all the time, the far order still gets its turn, on schedule', { timeout: 30_000 }, async () => {
  const at = somewhere();
  const [farShop, nearShop] = [await shopAt(place(at, 4500)), await shopAt(place(at, 50))];
  const rider = await riderAt(at);
  const far = await ready(farShop);
  const all = [far];
  let turns = 0;
  while (turns < 60) {
    turns++;
    all.push(...await times(2, () => ready(nearShop))); // always more than one rider can take
    await dispatch(all.at(-1)!);
    const { rows: [now] } = await pool.query(`SELECT id, order_id FROM offers WHERE rider_id = $1 AND status = 'PENDING'`, [rider.id]);
    if (now.order_id === far) break;
    await answer(rider, now.id, 'accept');
    await move(now.order_id, 'PICKED_UP', rider);
    await move(now.order_id, 'DELIVERED', rider);
    await savePings([{ riderId: rider.id, ...at }]);
    await older(all, 120); // two minutes pass for everyone
  }
  // Only close orders that became READY in its first 17 minutes can go ahead: two arrive every 2 minutes, one is served.
  // Without the waiting time in the score this would never end.
  const worst = Math.ceil((travelSeconds(4500) - travelSeconds(50)) / 120);
  expect(turns).toBeGreaterThan(3); // close orders did go first
  expect(turns).toBeLessThanOrEqual(2 * worst + 2);
  expect((await live(far))!.rider_id).toBe(rider.id);
});

test('STARVATION: an order that waited longer than the longest possible trip goes before every new one', async () => {
  const longest = travelSeconds(config.DISPATCH_RADIUS_METERS);
  const r = await rush({ far: 4990, farWaited: longest + 5 });
  await times(5, () => ready(r.nearShop));
  await dispatch(r.nearOrder);
  expect((await live(r.farOrder))!.rider_id).toBe(r.rider.id);
});

test('EXTREME WAITS: a month, a time in the future and a missing time are all handled', async () => {
  const month = await rush({ farWaited: 30 * 86_400 });
  expect(await firstInLine(month.nearOrder)).toBe(month.farOrder);
  const future = await rush({ farWaited: -3600 }); // a clock that was wrong
  expect(await firstInLine(future.farOrder)).toBe(future.nearOrder);
  await pool.query('DELETE FROM order_events WHERE order_id = $1', [future.farOrder]);
  expect(await firstInLine(future.farOrder)).toBe(future.nearOrder); // placed a moment ago
  mine.splice(mine.indexOf(future.farOrder), 1); // its history is no longer complete
});

test('AREAS: a rush in one city changes nothing in another, and riders stay in theirs', async () => {
  const busy = await rush({ farWaited: 0 });
  await times(4, () => ready(busy.nearShop, 5000)); // very long waits, but 60 km away
  const home = place(busy.at, 60_000);
  const [a, b] = [await ready(await shopAt(place(home, 4000))), await ready(await shopAt(place(home, 100)))];
  const [r1, r2] = [await riderAt(home), await riderAt(place(home, 50))];
  expect(await firstInLine(a)).toBe(a); // two orders, two slots
  await dispatch(a);
  await dispatch(b);
  expect([(await live(a))!.rider_id, (await live(b))!.rider_id].sort()).toEqual([r1.id, r2.id].sort());
  await dispatch(busy.farOrder);
  const { rows } = await pool.query(
    `SELECT o.restaurant_id FROM offers f JOIN orders o ON o.id = f.order_id WHERE f.rider_id = $1`, [busy.rider.id]);
  expect(rows).toEqual([{ restaurant_id: busy.nearShop.id }]);
});

test('AREAS: a busy neighbourhood out of the rider\'s reach does not count as a shortage here', async () => {
  const at = somewhere();
  const [mineShop, close, busy] = await times(3, (i) => shopAt(place(at, [4000, 100, 8000][i]!))); // the last is 8 km from the riders
  const [a] = await Promise.all([ready(mineShop!), ready(close!), ...Array.from({ length: 4 }, () => ready(busy!))]);
  await riderAt(at);
  await riderAt(place(at, -50));
  expect(await firstInLine(a)).toBe(a); // two orders in reach, two slots
});

// --- Switching off, and failing ---

test('SWITCHED OFF: the old behaviour, without a single extra query', async () => {
  config.SURGE = false;
  const r = await rush();
  const calls = [vi.spyOn(pool, 'query'), vi.spyOn(pool, 'connect'), vi.spyOn(readPool, 'query')];
  expect(await firstInLine(r.farOrder)).toBe(r.farOrder);
  for (const call of calls) expect(call).not.toHaveBeenCalled();
  expect(await dispatch(r.farOrder)).toBe('OFFERED');
  expect((await live(r.farOrder))!.rider_id).toBe(r.rider.id);
});

test('SWITCHED OFF midway: offers made during a rush finish normally', async () => {
  const r = await rush();
  await dispatch(r.farOrder);
  config.SURGE = false;
  const offer = (await live(r.nearOrder))!;
  expect((await answer(r.rider, offer.id, 'accept')).status).toBe(200);
  await move(r.nearOrder, 'PICKED_UP', r.rider);
  expect((await move(r.nearOrder, 'DELIVERED', r.rider)).status).toBe(200);
  expect(await dispatch(r.farOrder)).toBe('OFFERED');
});

test.each(['database', 'redis', 'hanging'] as const)('FAILURE (%s): the order is dispatched normally', async (what) => {
  const r = await rush();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  if (what === 'database') vi.spyOn(readPool, 'query').mockImplementationOnce(() => Promise.reject(new Error('connection lost')) as never);
  if (what === 'redis') vi.spyOn(redis, 'geopos').mockImplementationOnce(() => Promise.reject(new Error('connection lost')) as never);
  if (what === 'hanging') vi.spyOn(readPool, 'query').mockImplementationOnce(() => new Promise(() => {}) as never);
  const started = performance.now();
  expect(await dispatch(r.farOrder)).toBe('OFFERED');
  expect((await live(r.farOrder))!.rider_id).toBe(r.rider.id);
  expect(performance.now() - started).toBeLessThan(2000);
  expect(log.mock.calls[0]![0]).toContain('dispatching normally');
});

test('ADVISORY: Postgres refuses every change that surge could try, and stops a query that is too slow', async () => {
  const r = await rush();
  await expect(readPool.query('UPDATE riders SET load = 0 WHERE user_id = $1', [r.rider.id])).rejects.toThrow('read-only');
  await expect(readPool.query('INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1, $2, now())', [r.farOrder, r.rider.id])).rejects.toThrow('read-only');
  await expect(readPool.query('SELECT pg_sleep(3)')).rejects.toThrow('statement timeout');
});

test('FAILURE of the order that goes first does not stop the one that waits behind it', async () => {
  const r = await rush();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const connect = pool.connect.bind(pool);
  let calls = 0; // transactions. The first is the offer for the close order. pool.query() passes a callback
  vi.spyOn(pool, 'connect').mockImplementation(((callback?: never) =>
    (callback ? connect(callback) : ++calls === 1 ? Promise.reject(new Error('no connection')) : connect())) as never);
  expect(await dispatch(r.farOrder)).toBe('OFFERED');
  expect(calls).toBeGreaterThan(1);
  expect(await live(r.farOrder)).toBeDefined();
  expect(await live(r.nearOrder)).toBeUndefined();
});

// --- Everything at the same time ---

test('RACE: 20 workers, 10 orders, one slot: one offer, for the closest order', async () => {
  const at = somewhere();
  const ids = await times(10, async (i) => ready(await shopAt(place(at, 4500 - i * 450))));
  const rider = await riderAt(at);
  await times(20, (i) => dispatch(ids[i % 10]!));
  const offers = (await pool.query('SELECT order_id FROM offers WHERE rider_id = $1', [rider.id])).rows;
  expect(offers).toEqual([{ order_id: ids[9] }]);
});

test('RACE: the order that should go first is cancelled, taken or answered at the same moment', async () => {
  await times(12, async (i) => {
    const r = await rush();
    const [, other] = await Promise.all([dispatch(r.farOrder),
      i % 3 === 0 ? move(r.nearOrder, 'CANCELLED', t.admin) : i % 3 === 1 ? dispatch(r.nearOrder) : dispatchOrder(r.nearOrder)]);
    if (i % 3 === 0) expect((other as { status: number }).status).toBe(200);
    const [near, far] = [await live(r.nearOrder), await live(r.farOrder)];
    expect(near && far).toBeFalsy(); // one slot
    if (!near && !far) expect(await dispatch(r.farOrder)).toBe('OFFERED'); // the cancelled order gave its slot back
  });
});

test('STRESS: a rush with accepts, refusals, timeouts, cancellations and deliveries at once', async () => {
  const at = somewhere();
  const shops = await times(6, () => shopAt(place(at, (Math.random() - 0.5) * 6000, (Math.random() - 0.5) * 6000)));
  const ids = await times(36, (i) => ready(shops[i % 6]!, Math.random() * 900));
  const riders = await times(5, () => riderAt(place(at, (Math.random() - 0.5) * 3000), 2));
  const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];
  const rule = vi.spyOn(redis, 'geopos');
  await times(20, async (i) => {
    for (let step = 0; step < 12; step++) {
      const rider = pick(riders)!;
      const open = pick((await t.call('GET', `/api/riders/${rider.id}/offers`, rider)).body.offers as { offer_id: string }[]);
      const held = pick((await pool.query(`SELECT id, status FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`, [rider.id])).rows);
      const action = Math.random();
      if (action < 0.4) await dispatch(pick(ids)!);
      else if (action < 0.6 && open) expect((await answer(rider, open.offer_id, 'accept')).status).toBeLessThan(500);
      else if (action < 0.68 && open) expect((await answer(rider, open.offer_id, 'reject')).status).toBeLessThan(500);
      else if (action < 0.74 && open) {
        await pool.query(`UPDATE offers SET expires_at = clock_timestamp() - interval '1 ms' WHERE id = $1 AND status = 'PENDING'`, [open.offer_id]);
        await expireOffer(open.offer_id);
      } else if (action < 0.78) await move(ids[i]!, 'CANCELLED', t.admin);
      else if (held) expect((await move(held.id, held.status === 'READY' ? 'PICKED_UP' : 'DELIVERED', rider)).status).toBeLessThan(500);
    }
  });
  expect(rule).toHaveBeenCalled();
  await new Promise((done) => setTimeout(done, 1100)); // statistics are published about once a second
  expect(await deadlocks()).toBe(deadlocksBefore);
});

// --- The report ---

test('REPORT: admins see where orders wait; nobody else does, and nothing about people is in it', async () => {
  const r = await rush({ farWaited: 90_000_000, nearWaited: 80_000_000 }); // longest wait first: at the top of the list
  const report = async () => (await t.call('GET', '/api/ops/surge', t.admin)).body as { waiting_orders: number; areas: Record<string, unknown>[] };
  const body = await report();
  const row = body.areas.find((a) => a.restaurant_id === r.farShop.id)!;
  expect(row).toMatchObject({ waiting_here: 1, waiting_in_area: 2, free_slots_in_area: 1, shortage: true });
  expect(row.longest_wait_seconds).toBeGreaterThanOrEqual(90_000_000);
  expect(body.areas.length).toBeLessThanOrEqual(50);
  expect(Object.keys(row).sort()).toEqual(['free_slots_in_area', 'longest_wait_seconds', 'restaurant_id', 'shortage', 'waiting_here', 'waiting_in_area']);
  const text = JSON.stringify(body);
  for (const secret of [r.farShop.customer.id, r.farOrder, r.nearOrder, r.rider.id]) expect(text).not.toContain(secret);

  await dispatch(r.farOrder); // the only slot is reserved now, and its order no longer waits
  expect((await report()).areas.find((a) => a.restaurant_id === r.nearShop.id)).toMatchObject({ waiting_in_area: 1, free_slots_in_area: 0, shortage: true });
  expect((await t.call('GET', '/api/ops/surge')).status).toBe(401);
  for (const who of [r.farShop, r.farShop.customer, r.rider]) expect((await t.call('GET', '/api/ops/surge', who)).status).toBe(403);
});
