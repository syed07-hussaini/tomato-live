import { afterAll, beforeAll, expect, test } from 'vitest';
import { startApp, type Person } from './helpers.ts';

let t: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => { t = await startApp(); });
afterAll(() => t.stop());

const newUser = (extra = {}) => ({
  email: `u${crypto.randomUUID()}@example.test`, password: 'correct-horse', name: 'Asha', role: 'customer', ...extra,
});

test('register, then log in with any letter case', async () => {
  const user = newUser();
  const made = await t.call('POST', '/api/auth/register', null, user);
  expect(made.status).toBe(201);
  const login = await t.call('POST', '/api/auth/login', null, { email: user.email.toUpperCase(), password: user.password });
  expect(login.status).toBe(200);
  expect(login.body).toMatchObject({ id: made.body.id, role: 'customer', token: expect.any(String) });
});

test('wrong password and unknown email look the same', async () => {
  const user = newUser();
  await t.call('POST', '/api/auth/register', null, user);
  const wrong = await t.call('POST', '/api/auth/login', null, { email: user.email, password: 'nope-nope' });
  const unknown = await t.call('POST', '/api/auth/login', null, { email: 'nobody@example.test', password: 'nope-nope' });
  expect(wrong.status).toBe(401);
  expect(unknown).toEqual(wrong);
});

test('the same email registered 5 times at once makes one account', async () => {
  const user = newUser();
  const all = await Promise.all(Array.from({ length: 5 }, () => t.call('POST', '/api/auth/register', null, user)));
  expect(all.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
});

test('nobody can register as admin, and restaurants need a location', async () => {
  for (const extra of [{ role: 'admin' }, { role: 'restaurant' }, { password: 'short' }, { name: 'a\0b' }]) {
    const res = await t.call('POST', '/api/auth/register', null, newUser(extra));
    expect([res.status, res.code]).toEqual([400, 'VALIDATION_ERROR']);
  }
});

test('missing, tampered and unsigned tokens are rejected', async () => {
  const { customers: [c] } = await t.actors({ customers: 1 });
  const [head, , signature] = c!.token.split('.');
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const asAdmin = b64({ id: c!.id, role: 'admin' });
  const url = `/api/orders/${crypto.randomUUID()}`;
  for (const token of ['', 'junk', `${head}.${asAdmin}.${signature}`, `${b64({ alg: 'none', typ: 'JWT' })}.${asAdmin}.`]) {
    const res = await t.call('GET', url, { id: '', token } as Person);
    expect([res.status, res.code]).toEqual([401, 'UNAUTHORIZED']);
  }
  expect((await t.call('GET', url, c)).status).toBe(404);
});

test('eval actors have the shape the graders expect', async () => {
  const made = await t.actors({ riders: 3, restaurants: 2, customers: 1, rider_capacity: 2 });
  expect([made.riders.length, made.restaurants.length, made.customers.length]).toEqual([3, 2, 1]);
  expect(made.riders[0]).toEqual({ id: expect.any(String), token: expect.any(String), capacity: 2 });
  expect(made.customers[0]).toEqual({ id: expect.any(String), token: expect.any(String) });
});
