import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { pool } from '../src/db.ts';
import { redis } from '../src/redis.ts';
import { startApp, type Person } from './helpers.ts';

// Small limits for this file only, set before the settings are read. One token a minute = no refill during a test.
vi.hoisted(() => Object.assign(process.env, {
  RATE_ORDERS_BURST: '10', RATE_ORDERS_PER_MINUTE: '1', RATE_GENERAL_BURST: '15', RATE_GENERAL_PER_MINUTE: '1',
  RATE_LOCATION_BURST: '3', RATE_LOCATION_PER_MINUTE: '120', RATE_SUPPORT_BURST: '2', RATE_SUPPORT_PER_MINUTE: '60',
  RATE_LOGIN_BURST: '3', RATE_LOGIN_PER_MINUTE: '1',
}));

let t: Awaited<ReturnType<typeof startApp>>;
let second: FastifyInstance; // another API instance: it shares nothing with the first one but Redis and Postgres
beforeAll(async () => { t = await startApp(); second = await buildApp({ logger: false, gemini: null }); });
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await second.close(); await t.stop(); });

const send = (who: Person | null, method: 'GET' | 'POST', url: string, payload?: object, headers = {}, app: FastifyInstance = t.app) =>
  app.inject({ method, url, ...(payload && { payload }), headers: { ...(who && { authorization: `Bearer ${who.token}` }), ...headers } });
const order = (who: Person, restaurant: Person, key: string = crypto.randomUUID(), app?: FastifyInstance) =>
  send(who, 'POST', '/api/orders', { restaurant_id: restaurant.id, items: [{ name: 'Idli', price: 40 }] }, { 'idempotency-key': key }, app);
const ping = (rider: Person) => send(rider, 'POST', `/api/riders/${rider.id}/location`, { lat: -50, lng: 20 });
const count = (list: { statusCode: number }[], status: number) => list.filter((r) => r.statusCode === status).length;
const many = <T>(n: number, f: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => f(i)));
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const ordersOf = async (who: Person) => (await pool.query('SELECT count(*)::int AS n FROM orders WHERE customer_id = $1', [who.id])).rows[0].n;
const people = async () => {
  const a = await t.actors({ customers: 2, restaurants: 1, riders: 2, near: { lat: -50, lng: 20 } });
  return { a: a.customers[0]!, b: a.customers[1]!, restaurant: a.restaurants[0]!, rider: a.riders[0]!, rider2: a.riders[1]! };
};

test('50 orders at the same moment with 10 tokens: exactly 10 get through', async () => {
  const p = await people();
  const results = await many(50, () => order(p.a, p.restaurant));
  expect([count(results, 201), count(results, 429)]).toEqual([10, 40]);
  expect(await ordersOf(p.a)).toBe(10); // a refused request did nothing
  const refused = results.find((r) => r.statusCode === 429)!;
  const seconds = Number(refused.headers['retry-after']);
  expect(seconds).toBeGreaterThan(50); // one token a minute
  expect(seconds).toBeLessThanOrEqual(60);
  expect(refused.json().error).toMatchObject({ code: 'RATE_LIMITED', details: { retry_after_seconds: seconds } });
});

test('two API instances share one count', async () => {
  const p = await people();
  const results = await many(40, (i) => order(p.a, p.restaurant, undefined, i % 2 ? second : t.app));
  expect([count(results, 201), count(results, 429)]).toEqual([10, 30]);
});

test('an empty bucket affects neither other users nor the same user\'s other actions', async () => {
  const p = await people();
  const made = await many(12, () => order(p.a, p.restaurant));
  expect(count(made, 429)).toBe(2);
  expect((await order(p.b, p.restaurant)).statusCode).toBe(201);
  const id = made.find((r) => r.statusCode === 201)!.json().id;
  expect((await send(p.a, 'GET', `/api/orders/${id}`)).statusCode).toBe(200);
  expect((await send(p.a, 'POST', '/api/support/ask', { question: 'where?' })).statusCode).toBe(200);
});

test('each request is charged once: to its own bucket, or to the general one', async () => {
  const p = await people();
  const tokens = async (name: string, who: Person) => Number(await redis.hget(`rate:${name}:${who.id}`, 'tokens') ?? NaN);
  const id = (await order(p.a, p.restaurant)).json().id;
  await send(p.a, 'POST', '/api/support/ask', { question: 'where?' });
  await ping(p.rider);
  expect(await tokens('orders', p.a)).toBeCloseTo(9, 1);
  expect(await tokens('support', p.a)).toBeCloseTo(1, 0);
  expect(await redis.exists(`rate:general:${p.a.id}`, `rate:general:${p.rider.id}`)).toBe(0);
  await send(p.a, 'GET', `/api/orders/${id}`);
  expect(await tokens('general', p.a)).toBeCloseTo(14, 1);
  expect(await tokens('orders', p.a)).toBeCloseTo(9, 1);
});

test('the bucket refills steadily, and never above its size', async () => {
  const { rider } = await people();
  expect(count(await many(5, () => ping(rider)), 200)).toBe(3);
  await sleep(600); // a token comes back every 500 ms
  expect(count(await many(5, () => ping(rider)), 200)).toBe(1);
  await redis.hincrby(`rate:location:${rider.id}`, 'at', -3_600_000); // as if an hour had passed
  expect(count(await many(8, () => ping(rider)), 200)).toBe(3);
  const ttl = await redis.pttl(`rate:location:${rider.id}`);
  expect(ttl).toBeGreaterThan(0); // unused buckets disappear
  expect(ttl).toBeLessThanOrEqual(1500);
});

test('Retry-After is true: waiting that long is enough', async () => {
  const p = await people();
  await order(p.a, p.restaurant);
  const ask = () => send(p.a, 'POST', '/api/support/ask', { question: 'where?' });
  const refused = (await many(4, ask)).find((r) => r.statusCode === 429)!;
  await sleep(Number(refused.headers['retry-after']) * 1000);
  expect((await ask()).statusCode).toBe(200);
});

test('IDEMPOTENCY: a refused order can be sent again with the same key, and is made once', async () => {
  const p = await people();
  await many(10, () => order(p.a, p.restaurant));
  const key = crypto.randomUUID();
  expect((await order(p.a, p.restaurant, key)).statusCode).toBe(429);
  await redis.del(`rate:orders:${p.a.id}`);
  const first = await order(p.a, p.restaurant, key);
  const again = await order(p.a, p.restaurant, key);
  expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
  expect(again.json().id).toBe(first.json().id);
  expect(await ordersOf(p.a)).toBe(11);
});

test('AUTHENTICATION comes first: 401 and 403 stay as they were and cost nothing', async () => {
  const p = await people();
  expect(count(await many(20, () => ping({ ...p.rider, token: 'wrong' })), 401)).toBe(20);
  expect(count(await many(20, () => ping({ ...p.rider, token: p.a.token })), 403)).toBe(20);
  expect(await redis.exists(`rate:location:${p.rider.id}`, `rate:location:${p.a.id}`, `rate:general:${p.a.id}`)).toBe(0);
});

test('evaluator hooks, health and the payment webhook have no limit', async () => {
  for (const [method, url, payload, status] of [
    ['POST', '/api/eval/actors', { customers: 1, near: { lat: 1, lng: 1 } }, 200], ['GET', '/health', undefined, 200], ['POST', '/api/payments/webhook', {}, 401],
  ] as const) expect([url, count(await many(40, () => send(null, method, url, payload)), status)]).toEqual([url, 40]);
});

test('LOGIN: wrong guesses are limited even all at once, right passwords never are, strangers cannot lock you out', async () => {
  const email = `${crypto.randomUUID()}@example.com`;
  await send(null, 'POST', '/api/auth/register', { email, password: 'right-password', name: 'A', role: 'customer' });
  const login = (password: string, ip: string) => send(null, 'POST', '/api/auth/login', { email, password }, { 'x-real-ip': ip });
  for (let i = 0; i < 6; i++) expect((await login('right-password', '10.0.0.1')).statusCode).toBe(200); // more than the 3 allowed failures

  const guesses = await many(12, () => login('guess', '10.0.0.66'));
  expect([count(guesses, 401), count(guesses, 429)]).toEqual([3, 9]);
  expect(guesses.find((r) => r.statusCode === 429)!.headers['retry-after']).toBeDefined();
  expect((await login('right-password', '10.0.0.66')).statusCode).toBe(429);
  expect((await login('right-password', '10.0.0.1')).statusCode).toBe(200);
  expect((await redis.keys('rate:login:*')).join()).not.toContain('@');
});

test.each<[string, () => Promise<never>]>([
  ['refuses', () => Promise.reject(new Error('Connection is closed.'))],
  ['never answers', () => new Promise<never>(() => {})],
])('FAIL OPEN: when Redis %s, requests are allowed; afterwards limits work again', async (_name, broken) => {
  const p = await people();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const down = vi.spyOn(redis, 'eval').mockImplementation(broken);
  const started = Date.now();
  expect(count(await many(30, () => order(p.a, p.restaurant)), 201)).toBe(30);
  expect(Date.now() - started).toBeLessThan(3000);
  expect(console.error).toHaveBeenCalledTimes(1); // one line, not one per request
  down.mockRestore();
  expect(count(await many(15, () => order(p.a, p.restaurant)), 201)).toBe(10);
});
