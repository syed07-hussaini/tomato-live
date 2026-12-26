import { createHash } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import { buildApp } from '../src/app.ts';
import { pool } from '../src/db.ts';
import { redis } from '../src/redis.ts';

let app: Awaited<ReturnType<typeof buildApp>>;
let page: Awaited<ReturnType<typeof app.inject>>;

beforeAll(async () => {
  app = await buildApp({ logger: false });
  page = await app.inject('/');
});
afterAll(async () => {
  await app.close();
  await Promise.all([pool.end(), redis.quit()]);
});

test('the main link shows the page, with the version of the package', () => {
  expect(page.statusCode).toBe(200);
  expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(page.body).toContain(`v${pkg.version}`);
  expect(page.body).not.toContain('{{');
});

test('its links to the docs and the specification work', async () => {
  for (const url of ['/docs', '/docs/json']) {
    expect(page.body).toContain(`href="${url}"`);
    expect((await app.inject(url)).statusCode).toBe(200);
  }
});

test('no part is shown as up before the browser has asked /health', () => {
  const states = [...page.body.matchAll(/<span class="state" id="(\w+)">(\w+)<\/span>/g)].map((m) => [m[1], m[2]]);
  expect(states).toEqual(['api', 'postgres', 'redis', 'worker'].map((id) => [id, 'Checking']));
  expect(page.body).not.toMatch(/<[^>]*data-state="up"/);
});

test('the browser may run only the page\'s own script and style, and load nothing from elsewhere', () => {
  const policy = String(page.headers['content-security-policy']);
  for (const tag of ['script', 'style']) {
    const text = page.body.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))![1]!;
    expect(policy).toContain(`${tag}-src 'sha256-${createHash('sha256').update(text).digest('base64')}'`);
  }
  expect(policy).not.toContain('unsafe');
  expect(page.body).not.toMatch(/\s(style|on\w+)="/); // the policy would block these silently
  expect(page.body).not.toMatch(/(src|srcset)="|url\(|@import/);
  expect(page.body).not.toContain('\r');
});

test('the page is not listed as an API endpoint', async () => {
  expect(Object.keys((await app.inject('/docs/json')).json().paths)).not.toContain('/');
});
