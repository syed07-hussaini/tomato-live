import { afterAll, beforeAll, expect, test } from 'vitest';
import { signToken } from '../src/auth.ts';
import { pool } from '../src/db.ts';
import { acceptOffer, dispatchOrder } from '../src/offers.ts';
import { STATUSES } from '../src/order-state.ts';
import { startApp, type Person } from './helpers.ts';

let t: Awaited<ReturnType<typeof startApp>>;
let customer: Person, stranger: Person, restaurant: Person, otherRestaurant: Person, rider: Person;
beforeAll(async () => {
  t = await startApp();
  const a = await t.actors({ riders: 1, restaurants: 2, customers: 2 });
  [customer, stranger] = a.customers as [Person, Person];
  [restaurant, otherRestaurant] = a.restaurants as [Person, Person];
  rider = a.riders[0]!;
});
afterAll(() => t.stop());

const order = (extra = {}) => ({ restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 2, price: 80.1 }], ...extra });
const place = (body: object = order(), key: string = crypto.randomUUID(), who = customer) =>
  t.call('POST', '/api/orders', who, body, { 'idempotency-key': key });
const move = (id: string, status: string, who: Person) => t.call('POST', `/api/orders/${id}/status`, who, { status });
/** Shortcut: payments have their own tests. */
const pay = (id: string) => pool.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [id]);
/** Finds a rider through real dispatch, and has that rider accept. */
async function assignRider(id: string): Promise<Person> {
  await t.actors({ riders: 1 });
  await dispatchOrder(id);
  const { rows: [offer] } = await pool.query(`SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [id]);
  await acceptOffer(offer.rider_id, offer.id);
  return { id: offer.rider_id, token: signToken(t.app, { id: offer.rider_id, role: 'rider' }) };
}

test('an order has id, status and an exact total', async () => {
  const items = [{ name: 'Idli', quantity: 3, price: 0.1 }, { name: 'Vada', price: 19.99 }];
  const res = await place(order({ items }));
  expect(res.status).toBe(201);
  expect(res.body).toMatchObject({ id: expect.any(String), status: 'PLACED', total: 20.29, payment_status: 'PENDING' });
  expect((await t.call('GET', `/api/orders/${res.body.id}`, customer)).body).toEqual(res.body);
});

test('20 identical requests at once create one order', async () => {
  const key = crypto.randomUUID();
  const all = await Promise.all(Array.from({ length: 20 }, () => place(order(), key)));
  expect(all.filter((r) => r.status === 201)).toHaveLength(1);
  expect(all.filter((r) => r.status === 200)).toHaveLength(19);
  expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
  const events = await pool.query('SELECT 1 FROM order_events WHERE order_id = $1', [all[0]!.body.id]);
  expect(events.rowCount).toBe(1);
});

test('a key cannot be reused for a different order, but belongs to one customer only', async () => {
  const key = crypto.randomUUID();
  const first = await place(order(), key);
  const changed = await place(order({ items: [{ name: 'Tea', price: 10 }] }), key);
  expect([changed.status, changed.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
  const other = await place(order(), key, stranger);
  expect(other.status).toBe(201);
  expect(other.body.id).not.toBe(first.body.id);
});

test('bad orders get a 4xx, never a 500', async () => {
  const item = { name: 'Dosa', quantity: 1, price: 10 };
  const bad: [object, number][] = [
    [{}, 400], [order({ items: [] }), 400], [order({ items: [{ ...item, price: -5 }] }), 400],
    [order({ items: [{ ...item, price: 1.234 }] }), 400], [order({ items: [{ ...item, quantity: 1.5 }] }), 400],
    [order({ items: [{ ...item, name: 'a\0b' }] }), 400], [order({ drop: { lat: 200, lng: 0 } }), 400],
    [order({ items: Array(50).fill({ ...item, quantity: 50, price: 100_000 }) }), 400],
    [order({ restaurant_id: crypto.randomUUID() }), 404], [order({ restaurant_id: stranger.id }), 404],
  ];
  for (const [body, status] of bad) expect((await place(body)).status).toBe(status);
  expect((await t.call('POST', '/api/orders', customer, order())).status).toBe(400); // no Idempotency-Key
  expect((await place(order(), 'k', restaurant)).status).toBe(403);
});

test('the full journey works and is recorded', async () => {
  const { body: { id } } = await place();
  expect((await move(id, 'ACCEPTED', restaurant)).code).toBe('PAYMENT_REQUIRED');
  await pool.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [id]);
  expect((await move(id, 'ACCEPTED', restaurant)).body.status).toBe('ACCEPTED');
  expect((await move(id, 'READY', restaurant)).body.status).toBe('READY');
  expect((await move(id, 'PICKED_UP', t.admin)).code).toBe('NO_RIDER');
  const assigned = await assignRider(id);
  // Created after the assignment, so dispatch cannot have chosen this rider.
  const { riders: [outsider] } = await t.actors({ riders: 1 });
  expect((await move(id, 'PICKED_UP', outsider!)).status).toBe(403);
  expect((await pool.query('SELECT rider_id FROM orders WHERE id = $1', [id])).rows[0].rider_id).toBe(assigned.id);
  expect((await move(id, 'PICKED_UP', assigned)).body.status).toBe('PICKED_UP');
  expect((await move(id, 'DELIVERED', assigned)).body.status).toBe('DELIVERED');
  const { rows } = await pool.query('SELECT to_status FROM order_events WHERE order_id = $1 ORDER BY id', [id]);
  expect(rows.map((r) => r.to_status)).toEqual(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']);
});

test('all 36 status pairs: only the 7 legal ones succeed', async () => {
  const legal = ['PLACED>ACCEPTED', 'PLACED>CANCELLED', 'ACCEPTED>READY', 'ACCEPTED>CANCELLED',
    'READY>PICKED_UP', 'READY>CANCELLED', 'PICKED_UP>DELIVERED'];
  const worked: string[] = [];
  for (const from of STATUSES) {
    for (const to of STATUSES) {
      const { body: { id } } = await place();
      await pay(id);
      // Jump straight to a status, keeping the rider's load right: one order, one slot.
      const { riders: [r] } = await t.actors({ riders: ['READY', 'PICKED_UP', 'DELIVERED'].includes(from) ? 1 : 0 });
      await pool.query(`WITH slot AS (UPDATE riders SET load = $4 WHERE user_id = $3)
        UPDATE orders SET status = $2, rider_id = $3 WHERE id = $1`, [id, from, r?.id ?? null, from === 'DELIVERED' ? 0 : 1]);
      if (from === 'READY') await pool.query(`INSERT INTO offers (order_id, rider_id, status, expires_at, responded_at)
        VALUES ($1, $2, 'ACCEPTED', now(), now())`, [id, r!.id]);
      const res = await move(id, to, t.admin);
      if (res.status === 200) worked.push(`${from}>${to}`);
      else expect(res.status).toBeOneOf([403, 409]);
    }
  }
  expect(worked.sort()).toEqual(legal.sort());
});

test('each role can only make its own moves, on its own orders', async () => {
  const { body: { id } } = await place();
  await pay(id);
  expect((await move(id, 'ACCEPTED', customer)).status).toBe(403);
  expect((await move(id, 'ACCEPTED', rider)).status).toBe(403);
  expect((await move(id, 'ACCEPTED', otherRestaurant)).status).toBe(403);
  expect((await t.call('GET', `/api/orders/${id}`, stranger)).status).toBe(403);
  expect((await move(id, 'ACCEPTED', restaurant)).status).toBe(200);
  expect((await move(id, 'CANCELLED', customer)).status).toBe(409); // too late: food is being cooked
  const cancelled = await move(id, 'CANCELLED', restaurant);
  expect(cancelled.body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
});

test('accept and cancel at the same moment: exactly one wins', async () => {
  for (let i = 0; i < 15; i++) {
    const { body: { id } } = await place();
    await pay(id);
    const results = await Promise.all([
      move(id, 'ACCEPTED', restaurant), move(id, 'CANCELLED', customer), move(id, 'ACCEPTED', restaurant),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
  }
});
