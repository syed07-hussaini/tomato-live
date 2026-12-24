import { afterAll, beforeAll, expect, test } from 'vitest';
import { config } from '../src/config.ts';
import { pool } from '../src/db.ts';
import { sign, verify } from '../src/webhook-signature.ts';
import { startApp, type Person } from './helpers.ts';

const secret = config.PAYMENT_WEBHOOK_SECRET!;
let t: Awaited<ReturnType<typeof startApp>>;
let customer: Person, restaurant: Person;
beforeAll(async () => {
  t = await startApp();
  const a = await t.actors({ restaurants: 1, customers: 1 });
  customer = a.customers[0]!;
  restaurant = a.restaurants[0]!;
});
afterAll(() => t.stop());

const place = async () => (await t.call('POST', '/api/orders', customer,
  { restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 3, price: 33.35 }] },
  { 'idempotency-key': crypto.randomUUID() })).body as { id: string; total: number };
const event = (o: { id: string; total: number }, extra = {}) => ({
  id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total }, ...extra,
});
/** Sends the exact bytes given, as a real provider would. */
const send = async (body: object | string, signature?: string | null) => {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const header = signature === undefined ? sign(secret, Buffer.from(raw)) : signature;
  const res = await t.app.inject({
    method: 'POST', url: '/api/payments/webhook', payload: raw,
    headers: { 'content-type': 'application/json', ...(header !== null && { 'x-signature': header }) },
  });
  return { status: res.statusCode, body: res.json(), code: res.json().error?.code };
};
const paymentStatus = async (id: string) => (await t.call('GET', `/api/orders/${id}`, customer)).body.payment_status;
const move = (id: string, status: string, who: Person) => t.call('POST', `/api/orders/${id}/status`, who, { status });

test('the signature matches the formula in the brief', () => {
  // Computed separately with: printf '1700000000.{"a":1}' | openssl dgst -sha256 -hmac whsec_aiopen_r2_test
  const expected = '6b0b8cabed50e9a63974ed8292b3f79dea3671edd7f076cdbdb1d8aac1330da8';
  expect(sign('whsec_aiopen_r2_test', Buffer.from('{"a":1}'), 1_700_000_000)).toBe(`t=1700000000,v1=${expected}`);
});

test('payment unlocks acceptance', async () => {
  const o = await place();
  expect((await move(o.id, 'ACCEPTED', restaurant)).code).toBe('PAYMENT_REQUIRED');
  expect((await send(event(o))).body).toEqual({ received: true, outcome: 'PAID', duplicate: false });
  expect((await move(o.id, 'ACCEPTED', restaurant)).status).toBe(200);
});

test('forged messages are refused and change nothing', async () => {
  const o = await place();
  const body = event(o);
  const raw = Buffer.from(JSON.stringify(body));
  const now = Math.floor(Date.now() / 1000);
  const good = sign(secret, raw);
  const forged: [string, string | null][] = [
    ['no header', null], ['empty', ''], ['nonsense', 'abc'], ['no timestamp', good.split(',')[1]!],
    ['wrong secret', sign('whsec_wrong_secret_value', raw)], ['short signature', good.slice(0, -2)],
    ['too old', sign(secret, raw, now - 600)], ['far future', sign(secret, raw, now + 600)],
    ['old signature with a new timestamp', `t=${now + 1},${sign(secret, raw, now - 900).split(',')[1]}`],
  ];
  for (const [name, header] of forged) {
    const res = await send(body, header);
    expect([name, res.status, res.code]).toEqual([name, 401, 'INVALID_SIGNATURE']);
  }
  // A real signature, but the body was changed on the way.
  expect((await send({ ...body, data: { order_id: (await place()).id, amount: o.total } }, good)).status).toBe(401);
  expect((await send(JSON.stringify(body) + ' ', good)).status).toBe(401);
  expect(await paymentStatus(o.id)).toBe('PENDING');
});

test('a message may be 5 minutes off in either direction, and not a second more', () => {
  const raw = Buffer.from('{}');
  const now = 1_800_000_000; // a fixed clock, so a slow computer cannot change the result
  for (const [offset, accepted] of [[0, true], [-300, true], [300, true], [-301, false], [301, false]] as const) {
    expect([offset, verify(secret, raw, sign(secret, raw, now + offset), now)]).toEqual([offset, accepted]);
  }
});

test('the signature is checked on the raw bytes, not on re-formatted JSON', async () => {
  const o = await place();
  const spaced = JSON.stringify(event(o), null, 4);
  expect((await send(spaced)).status).toBe(200);
  expect(verify(secret, Buffer.from(spaced), sign(secret, Buffer.from(JSON.stringify(JSON.parse(spaced)))))).toBe(false);
});

test('20 copies of one event at once count once', async () => {
  const o = await place();
  const body = event(o);
  const all = await Promise.all(Array.from({ length: 20 }, () => send(body)));
  expect(all.every((r) => r.status === 200 && r.body.outcome === 'PAID')).toBe(true);
  expect(all.filter((r) => !r.body.duplicate)).toHaveLength(1);
  expect((await pool.query('SELECT 1 FROM payment_events WHERE order_id = $1', [o.id])).rowCount).toBe(1);
});

test('one event id sent for two orders at once pays only one', async () => {
  for (let i = 0; i < 10; i++) {
    const [a, b] = [await place(), await place()];
    const id = `evt_${crypto.randomUUID()}`;
    const results = await Promise.all([send(event(a, { id })), send(event(b, { id }))]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect([await paymentStatus(a.id), await paymentStatus(b.id)].sort()).toEqual(['PAID', 'PENDING']);
  }
});

test('wrong amounts, unknown orders and bad bodies are refused', async () => {
  const o = await place();
  expect((await send(event({ ...o, total: o.total - 0.01 }))).code).toBe('AMOUNT_MISMATCH');
  expect((await send(event({ ...o, id: crypto.randomUUID() }))).status).toBe(404);
  for (const bad of ['{oops', '[]', 'null', '', JSON.stringify({ id: 'x', type: 'payment.succeeded' }), JSON.stringify(event(o, { id: '' }))]) {
    expect([bad, (await send(bad)).status]).toEqual([bad, 400]);
  }
  expect(await paymentStatus(o.id)).toBe('PENDING');
  expect((await send(event(o))).body.outcome).toBe('PAID'); // the correct event still works afterwards
});

test('a replay after the order moved on does not disturb it', async () => {
  const o = await place();
  const body = event(o);
  await send(body);
  await move(o.id, 'ACCEPTED', restaurant);
  expect((await send(body)).body).toMatchObject({ duplicate: true });
  expect((await send(event(o))).body.outcome).toBe('ALREADY_PAID');
  expect((await t.call('GET', `/api/orders/${o.id}`, customer)).body).toMatchObject({ status: 'ACCEPTED', payment_status: 'PAID' });
});

test('paying a cancelled order leaves it cancelled and marks a refund', async () => {
  const o = await place();
  await move(o.id, 'CANCELLED', customer);
  expect((await send(event(o))).body.outcome).toBe('REFUND_DUE');
  expect((await t.call('GET', `/api/orders/${o.id}`, customer)).body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
});

test('cancel and payment at the same moment never lose the money', async () => {
  for (let i = 0; i < 15; i++) {
    const o = await place();
    await Promise.all([move(o.id, 'CANCELLED', customer), send(event(o))]);
    expect(await paymentStatus(o.id)).toBe('REFUND_DUE');
  }
});

test('other event types are acknowledged and ignored', async () => {
  const o = await place();
  expect((await send(event(o, { type: 'payment.failed' }))).body.outcome).toBe('IGNORED');
  expect(await paymentStatus(o.id)).toBe('PENDING');
});
