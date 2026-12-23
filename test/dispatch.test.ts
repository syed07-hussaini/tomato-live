import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { pool } from '../src/db.ts';
import { handleJob, recover, startDispatchWorker } from '../src/dispatch-queue.ts';
import { acceptOffer, dispatchOrder, expireOffer, overdueOffers, waitingOrders } from '../src/offers.ts';
import { savePings } from '../src/rider-locations.ts';
import { redis } from '../src/redis.ts';
import { startApp, wrongLoads, type Person } from './helpers.ts';

let t: Awaited<ReturnType<typeof startApp>>;
let deadlocksBefore = 0;
const deadlocks = async () => Number((await pool.query('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()')).rows[0].deadlocks);
beforeAll(async () => { t = await startApp(); deadlocksBefore = await deadlocks(); });
afterAll(() => t.stop());
afterEach(async () => { expect(await wrongLoads()).toEqual([]); }); // the load rule, after every single test

type Shop = Person & { customer: Person; lat: number; lng: number };
/** A restaurant alone in the South Atlantic, so tests never see each other's riders. */
async function shop(): Promise<Shop> {
  const near = { lat: -20 - Math.random() * 30, lng: -30 + Math.random() * 35 };
  const { restaurants: [r], customers: [c] } = await t.actors({ restaurants: 1, customers: 1, near });
  const { rows: [at] } = await pool.query('SELECT lat, lng FROM users WHERE id = $1', [r!.id]);
  return { ...r!, customer: c!, lat: at.lat, lng: at.lng };
}
const place = (s: Shop, meters: number) => ({ lat: s.lat + meters / 111_195, lng: s.lng });
async function ridersAt(s: Shop, meters: number[], capacity = 2): Promise<Person[]> {
  const { riders } = await t.actors({ riders: meters.length, rider_capacity: capacity });
  await savePings(riders.map((r, i) => ({ riderId: r.id, ...place(s, meters[i]!) })));
  return riders;
}
const move = (id: string, status: string, who: Person) => t.call('POST', `/api/orders/${id}/status`, who, { status });
async function readyOrder(s: Shop): Promise<string> {
  const { body: { id } } = await t.call('POST', '/api/orders', s.customer,
    { restaurant_id: s.id, items: [{ name: 'Dosa', price: 80 }] }, { 'idempotency-key': crypto.randomUUID() });
  await pool.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [id]);
  await move(id, 'ACCEPTED', s);
  expect((await move(id, 'READY', s)).status).toBe(200);
  return id;
}
const readyOrders = (s: Shop, n: number) => Promise.all(Array.from({ length: n }, () => readyOrder(s)));
const offersOf = async (r: Person) => (await t.call('GET', `/api/riders/${r.id}/offers`, r)).body.offers as { offer_id: string; order_id: string }[];
const answer = (r: Person, offerId: string, what: 'accept' | 'reject') => t.call('POST', `/api/riders/${r.id}/offers/${offerId}/${what}`, r);
const load = async (r: Person) => (await pool.query('SELECT load FROM riders WHERE user_id = $1', [r.id])).rows[0].load as number;
const orderRow = async (id: string) => (await pool.query('SELECT status, rider_id FROM orders WHERE id = $1', [id])).rows[0];
const runOut = (offerId: string) => pool.query(`UPDATE offers SET expires_at = clock_timestamp() - interval '1 ms' WHERE id = $1`, [offerId]);
async function offered(orderId: string) {
  const result = await dispatchOrder(orderId);
  if (typeof result === 'string') throw new Error(`expected an offer, got ${result}`);
  return result;
}

test('READY only queues the work: the request itself makes no offer', async () => {
  const s = await shop();
  await ridersAt(s, [100]);
  const id = await readyOrder(s);
  expect((await pool.query('SELECT 1 FROM offers WHERE order_id = $1', [id])).rowCount).toBe(0);
});

test('the nearest rider is asked, with a 30 second window and one reserved slot', async () => {
  const s = await shop();
  const [far, near] = await ridersAt(s, [900, 200]) as [Person, Person];
  const id = await readyOrder(s);
  const offer = await offered(id);
  expect(offer.riderId).toBe(near.id);
  expect(await offersOf(near)).toEqual([{ offer_id: offer.offerId, order_id: id }]);
  expect(await offersOf(far)).toEqual([]);
  expect([await load(near), await load(far)]).toEqual([1, 0]);
  const { rows: [w] } = await pool.query('SELECT extract(epoch FROM expires_at - created_at)::float AS s FROM offers WHERE id = $1', [offer.offerId]);
  expect(w.s).toBeCloseTo(30, 1);
});

test('riders outside the radius are never asked', async () => {
  const s = await shop();
  await ridersAt(s, [5050]);
  const id = await readyOrder(s);
  expect(await dispatchOrder(id)).toBe('NO_RIDER');
  const [inside] = await ridersAt(s, [4950]);
  expect((await offered(id)).riderId).toBe(inside!.id);
});

test('offline and silent riders are skipped', async () => {
  const s = await shop();
  const [silent, online] = await ridersAt(s, [50, 800]) as [Person, Person];
  await redis.zadd('riders:seen', Date.now() - 60_000, silent.id);
  expect((await offered(await readyOrder(s))).riderId).toBe(online.id);
});

test('a full rider is skipped, and asked again once a delivery frees a slot', async () => {
  const s = await shop();
  const [near, far] = await ridersAt(s, [100, 900], 1) as [Person, Person];
  const [a, b, c] = await readyOrders(s, 3) as [string, string, string];
  const first = await offered(a);
  expect(first.riderId).toBe(near.id);
  expect((await offered(b)).riderId).toBe(far.id);
  expect(await dispatchOrder(c)).toBe('NO_RIDER');
  await answer(near, first.offerId, 'accept');
  await move(a, 'PICKED_UP', near);
  expect(await dispatchOrder(c)).toBe('NO_RIDER'); // still carrying it
  await move(a, 'DELIVERED', near);
  expect(await load(near)).toBe(0);
  expect((await move(a, 'DELIVERED', near)).status).toBe(409); // a repeat must not free a second slot
  expect((await offered(c)).riderId).toBe(near.id);
});

test('accepting assigns the rider and leaves the status READY', async () => {
  const s = await shop();
  const [r] = await ridersAt(s, [100]) as [Person];
  const id = await readyOrder(s);
  const { offerId } = await offered(id);
  expect((await answer(r, offerId, 'accept')).body).toEqual({ offer_id: offerId, order_id: id, status: 'ACCEPTED' });
  expect(await orderRow(id)).toEqual({ status: 'READY', rider_id: r.id });
  expect(await load(r)).toBe(1);
  expect(await offersOf(r)).toEqual([]);
  expect((await move(id, 'PICKED_UP', r)).body.status).toBe('PICKED_UP');
});

test('20 accepts of one offer at once: one assignment, the same answer each time', async () => {
  const s = await shop();
  const [r] = await ridersAt(s, [100]) as [Person];
  const id = await readyOrder(s);
  const { offerId } = await offered(id);
  const all = await Promise.all(Array.from({ length: 20 }, () => answer(r, offerId, 'accept')));
  expect(all.map((x) => x.status)).toEqual(Array(20).fill(200));
  expect(await load(r)).toBe(1);
  await runOut(offerId);
  expect((await answer(r, offerId, 'accept')).status).toBe(200); // repeating a success is still a success later
});

test('one rider cannot use another rider\'s offer', async () => {
  const s = await shop();
  const [near, other] = await ridersAt(s, [100, 200]) as [Person, Person];
  const { offerId } = await offered(await readyOrder(s));
  expect((await answer(other, offerId, 'accept')).code).toBe('OFFER_NOT_FOUND');
  expect((await t.call('POST', `/api/riders/${near.id}/offers/${offerId}/accept`, other)).status).toBe(403);
  expect((await t.call('GET', `/api/riders/${near.id}/offers`, other)).status).toBe(403);
  expect((await t.call('POST', `/api/riders/${near.id}/offers/${offerId}/accept`, s.customer)).status).toBe(403);
});

test('a late accept is refused, before and after the next rider has the offer', async () => {
  const s = await shop();
  const [near, far] = await ridersAt(s, [100, 900]) as [Person, Person];
  const id = await readyOrder(s);
  const first = await offered(id);
  await runOut(first.offerId);
  expect((await answer(near, first.offerId, 'accept')).code).toBe('OFFER_EXPIRED'); // nobody has closed it yet
  expect(await offersOf(near)).toEqual([]);
  expect(await handleJob({ offerId: first.offerId })).toBe('OFFERED'); // the timer job: close, then ask the next
  const [second] = await offersOf(far);
  expect(second!.order_id).toBe(id);
  expect((await answer(near, first.offerId, 'accept')).code).toBe('OFFER_EXPIRED');
  expect((await answer(far, second!.offer_id, 'accept')).status).toBe(200);
  expect((await answer(near, first.offerId, 'accept')).code).toBe('OFFER_EXPIRED');
  expect((await orderRow(id)).rider_id).toBe(far.id);
  expect([await load(near), await load(far)]).toEqual([0, 1]);
});

test('an accept that waits for a lock past the deadline is refused', async () => {
  const s = await shop();
  const [r] = await ridersAt(s, [100]) as [Person];
  const id = await readyOrder(s);
  const { offerId } = await offered(id);
  const blocker = await pool.connect();
  await blocker.query('BEGIN');
  await blocker.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [id]);
  await pool.query(`UPDATE offers SET expires_at = clock_timestamp() + interval '300 ms' WHERE id = $1`, [offerId]);
  const accept = answer(r, offerId, 'accept'); // sent in time, but stuck behind the lock
  await new Promise((done) => setTimeout(done, 600));
  await blocker.query('COMMIT');
  blocker.release();
  expect((await accept).code).toBe('OFFER_EXPIRED');
});

test('an offer that still has time cannot be expired early', async () => {
  const s = await shop();
  await ridersAt(s, [100]);
  const { offerId } = await offered(await readyOrder(s));
  expect(await expireOffer(offerId)).toBeNull();
});

test('reject moves on at once, and the 60 second cooldown holds against every retry', async () => {
  const s = await shop();
  const [near, far] = await ridersAt(s, [100, 900]) as [Person, Person];
  const id = await readyOrder(s);
  const first = await offered(id);
  expect((await answer(near, first.offerId, 'reject')).status).toBe(200);
  expect((await answer(near, first.offerId, 'reject')).status).toBe(200); // a repeat frees nothing twice
  expect(await load(near)).toBe(0);
  expect((await answer(near, first.offerId, 'accept')).code).toBe('OFFER_REJECTED');
  const second = await offered(id);
  expect(second.riderId).toBe(far.id);
  await answer(far, second.offerId, 'reject');
  for (let i = 0; i < 10; i++) expect(await dispatchOrder(id)).toBe('NO_RIDER');
  expect((await offered(await readyOrder(s))).riderId).toBe(near.id); // other orders are not affected
  await pool.query(`UPDATE offers SET responded_at = clock_timestamp() - interval '59 s' WHERE id = $1`, [first.offerId]);
  expect(await dispatchOrder(id)).toBe('NO_RIDER');
  await pool.query(`UPDATE offers SET responded_at = clock_timestamp() - interval '61 s' WHERE id = $1`, [first.offerId]);
  expect((await offered(id)).riderId).toBe(near.id);
});

test('after a timeout, riders not asked yet come first; a lone rider is asked again', async () => {
  const s = await shop();
  const [near, far] = await ridersAt(s, [100, 900]) as [Person, Person];
  const id = await readyOrder(s);
  const asked: string[] = [];
  for (let i = 0; i < 4; i++) {
    const offer = await offered(id);
    asked.push(offer.riderId);
    await runOut(offer.offerId);
    await expireOffer(offer.offerId);
  }
  expect(asked).toEqual([near.id, far.id, near.id, far.id]);
});

test('no rider: the order waits, and recovery finds one who comes online later', async () => {
  const s = await shop();
  const id = await readyOrder(s);
  expect(await dispatchOrder(id)).toBe('NO_RIDER');
  expect((await orderRow(id)).status).toBe('READY');
  expect(await waitingOrders()).toContain(id);
  const [r] = await ridersAt(s, [300]) as [Person];
  expect((await offered(id)).riderId).toBe(r.id);
  expect(await waitingOrders()).not.toContain(id);
});

test('the same dispatch 20 times at once makes one offer', async () => {
  const s = await shop();
  const riders = await ridersAt(s, [100, 200, 300]);
  const id = await readyOrder(s);
  const all = await Promise.all(Array.from({ length: 20 }, () => dispatchOrder(id)));
  expect(all.filter((r) => typeof r === 'object')).toHaveLength(1);
  expect((await Promise.all(riders.map(load))).reduce((a, b) => a + b)).toBe(1);
});

test('50 orders at once for one rider with 2 slots: exactly 2 offers', async () => {
  const s = await shop();
  const [r] = await ridersAt(s, [100]) as [Person];
  const orders = await readyOrders(s, 50);
  const all = await Promise.all(orders.map(dispatchOrder));
  expect(all.filter((x) => typeof x === 'object')).toHaveLength(2);
  expect(await load(r)).toBe(2);
});

test('60 orders at once for 20 riders fill exactly 40 slots, and all can be accepted together', async () => {
  const s = await shop();
  const riders = await ridersAt(s, Array.from({ length: 20 }, (_, i) => 100 + i * 100));
  const orders = await readyOrders(s, 60);
  await Promise.all(orders.map(dispatchOrder));
  await Promise.all(riders.map(async (r) => {
    const mine = await offersOf(r);
    expect(mine).toHaveLength(2);
    expect((await Promise.all(mine.map((o) => answer(r, o.offer_id, 'accept')))).every((x) => x.status === 200)).toBe(true);
  }));
  const { rows } = await pool.query('SELECT rider_id, count(*)::int AS n FROM orders WHERE id = ANY($1) AND rider_id IS NOT NULL GROUP BY 1', [orders]);
  expect(rows).toHaveLength(20);
  expect(rows.every((x) => x.n === 2)).toBe(true);
});

test('accept racing with expiry: always exactly one outcome', async () => {
  const s = await shop();
  for (let i = 0; i < 20; i++) {
    const [r] = await ridersAt(s, [100 + i]) as [Person];
    const id = await readyOrder(s);
    const { offerId, riderId } = await offered(id);
    await pool.query(`UPDATE offers SET expires_at = clock_timestamp() + make_interval(secs => $2) WHERE id = $1`, [offerId, 0.004]);
    const wait = new Promise((done) => setTimeout(done, i % 10));
    const [accepted] = await Promise.all([
      wait.then(() => acceptOffer(riderId, offerId)).then(() => true, () => false),
      (async () => { while (!(await expireOffer(offerId)) && !(await orderRow(id)).rider_id); })(),
    ]);
    expect((await orderRow(id)).rider_id).toBe(accepted ? riderId : null);
    await move(id, 'CANCELLED', t.admin);
    await redis.zrem('riders:seen', r.id);
  }
});

test('accept, reject and cancel at the same moment stay consistent', async () => {
  const s = await shop();
  const [r] = await ridersAt(s, [100]) as [Person];
  for (let i = 0; i < 20; i++) {
    const id = await readyOrder(s);
    const { offerId } = await offered(id);
    const [a, b, c] = await Promise.all([answer(r, offerId, 'accept'), answer(r, offerId, 'reject'), move(id, 'CANCELLED', t.admin)]);
    expect(a!.status === 200 && b!.status === 200).toBe(false);
    expect(c!.status).toBe(200);
    expect((await orderRow(id)).status).toBe('CANCELLED');
    expect(await load(r)).toBe(0); // whoever won, the slot is free again
  }
});

test('cancelling withdraws a pending offer', async () => {
  const s = await shop();
  const [r] = await ridersAt(s, [100]) as [Person];
  const id = await readyOrder(s);
  const { offerId } = await offered(id);
  await move(id, 'CANCELLED', t.admin);
  expect(await offersOf(r)).toEqual([]);
  expect((await answer(r, offerId, 'accept')).code).toBe('OFFER_CANCELLED');
  expect(await dispatchOrder(id)).toBe('NOT_WAITING');
});

test('stress: everything at once on few riders, with no deadlock', async () => {
  const s = await shop();
  const riders = await ridersAt(s, [100, 200, 300, 400]);
  const orders = await readyOrders(s, 40);
  await Promise.all(Array.from({ length: 12 }, async (_, w) => {
    for (let i = 0; i < 15; i++) {
      const id = orders[(w * 7 + i * 3) % orders.length]!;
      const r = riders[(w + i) % riders.length]!;
      await dispatchOrder(id);
      for (const o of await offersOf(r)) {
        const act = Math.random();
        if (act < 0.4) await answer(r, o.offer_id, 'accept');
        else if (act < 0.6) await answer(r, o.offer_id, 'reject');
        else if (act < 0.8) { await runOut(o.offer_id).catch(() => {}); await expireOffer(o.offer_id); }
        else await move(o.order_id, 'CANCELLED', t.admin);
      }
      const { rows: [mine] } = await pool.query(`SELECT id FROM orders WHERE rider_id = $1 AND status = 'READY' LIMIT 1`, [r.id]);
      if (mine && Math.random() < 0.6) { await move(mine.id, 'PICKED_UP', r); await move(mine.id, 'DELIVERED', r); }
    }
  }));
  const { rows } = await pool.query(`SELECT order_id FROM offers WHERE order_id = ANY($1) AND status = 'ACCEPTED' GROUP BY 1 HAVING count(*) > 1`, [orders]);
  expect(rows).toEqual([]);
});

test('worker end to end: a lost queue event and an unclosed offer are both recovered', async () => {
  const s = await shop();
  const [near, far] = await ridersAt(s, [100, 900]) as [Person, Person];
  const worker = startDispatchWorker();
  try {
    const id = await readyOrder(s);
    await vi.waitFor(async () => expect(await offersOf(near)).toHaveLength(1), { timeout: 5000 }); // the normal path
    // As if the worker died after making the offer: the 30 s are over and nobody closed it.
    const [offer] = await offersOf(near);
    await runOut(offer!.offer_id);
    expect(await overdueOffers()).toContain(offer!.offer_id);
    await recover();
    await vi.waitFor(async () => expect((await offersOf(far)).map((o) => o.order_id)).toEqual([id]), { timeout: 5000 });

    // As if the api died between saving READY and adding the job.
    const lost = await shop();
    const [r] = await ridersAt(lost, [100]) as [Person];
    const { body: { id: lostId } } = await t.call('POST', '/api/orders', lost.customer,
      { restaurant_id: lost.id, items: [{ name: 'Idli', price: 40 }] }, { 'idempotency-key': 'lost' });
    await pool.query(`UPDATE orders SET payment_status = 'PAID', status = 'READY' WHERE id = $1`, [lostId]);
    await recover();
    await vi.waitFor(async () => expect((await offersOf(r)).map((o) => o.order_id)).toEqual([lostId]), { timeout: 5000 });
  } finally {
    await worker.close();
  }
});

test('Postgres saw no deadlock during these tests', async () => {
  await new Promise((done) => setTimeout(done, 1100)); // statistics are published about once a second
  expect(await deadlocks()).toBe(deadlocksBefore);
});
