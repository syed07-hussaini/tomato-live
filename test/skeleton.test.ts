import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../src/app.ts';
import { pool, withTransaction } from '../src/db.ts';
import { AppError } from '../src/errors.ts';
import { migrate } from '../src/migrate.ts';
import { redis } from '../src/redis.ts';

let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  await migrate();
  app = await buildApp({ logger: false });
  app.get('/boom', async () => { throw new Error('secret detail'); });
  app.get('/conflict', async () => { throw new AppError(409, 'EXAMPLE', 'Conflict'); });
  app.post('/echo', { schema: { body: z.object({ n: z.number() }) } }, async (req) => req.body);
});
afterAll(async () => {
  await app.close();
  await Promise.all([pool.end(), redis.quit()]);
});

test('health reports Postgres and Redis as up', async () => {
  const res = await app.inject('/health');
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ postgres: 'up', redis: 'up' });
});

test('the bare link leads to the docs, and is not listed as an API endpoint', async () => {
  const res = await app.inject('/');
  expect([res.statusCode, res.headers.location]).toEqual([302, '/docs']);
  expect((await app.inject('/docs')).statusCode).toBe(200);
  expect(Object.keys((await app.inject('/docs/json')).json().paths)).not.toContain('/');
});

test('every kind of error uses the same body', async () => {
  const cases = [
    [await app.inject('/nope'), 404, 'NOT_FOUND'],
    [await app.inject('/conflict'), 409, 'EXAMPLE'],
    [await app.inject('/boom'), 500, 'INTERNAL_ERROR'],
    [await app.inject({ method: 'POST', url: '/echo', payload: { n: 'x' } }), 400, 'VALIDATION_ERROR'],
    [await app.inject({ method: 'POST', url: '/echo', headers: { 'content-type': 'application/json' }, payload: '{bad' }), 400, 'BAD_REQUEST'],
  ] as const;
  for (const [res, status, code] of cases) {
    expect(res.statusCode).toBe(status);
    expect(res.json().error).toMatchObject({ code, message: expect.any(String) });
  }
});

test('an unexpected error does not leak its message', async () => {
  expect((await app.inject('/boom')).body).not.toContain('secret detail');
});

test('a failed transaction leaves nothing behind', async () => {
  const name = `rollback-${Date.now()}`;
  await expect(withTransaction(async (tx) => {
    await tx.query(`INSERT INTO users (role, name) VALUES ('customer', $1)`, [name]);
    throw new Error('stop');
  })).rejects.toThrow('stop');
  expect((await pool.query('SELECT 1 FROM users WHERE name = $1', [name])).rowCount).toBe(0);
});

test('migrations are safe to run again and at the same time', async () => {
  expect(await Promise.all([migrate(), migrate(), migrate()])).toEqual([[], [], []]);
});
