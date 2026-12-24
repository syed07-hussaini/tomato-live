import type { InjectOptions } from 'fastify';
import { buildApp } from '../src/app.ts';
import { signToken } from '../src/auth.ts';
import { pool } from '../src/db.ts';
import { closeQueue } from '../src/dispatch-queue.ts';
import type { Gemini } from '../src/gemini.ts';
import { migrate } from '../src/migrate.ts';
import { redis } from '../src/redis.ts';

export type Person = { id: string; token: string };
export const near = { lat: 12.9716, lng: 77.5946 };

/** Tests never call the real Gemini: pass a fake, or none. */
export async function startApp(gemini: Gemini | null = null) {
  await migrate();
  const app = await buildApp({ logger: false, gemini });

  const call = async (method: 'GET' | 'POST', url: string, who?: Person | null, payload?: object, headers = {}) => {
    const options: InjectOptions = { method, url, headers: { ...(who && { authorization: `Bearer ${who.token}` }), ...headers } };
    if (payload) options.payload = payload;
    const res = await app.inject(options);
    return { status: res.statusCode, body: res.json(), code: res.json().error?.code as string | undefined };
  };

  const actors = async (counts: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number; near?: { lat: number; lng: number } }) =>
    (await call('POST', '/api/eval/actors', null, { near, ...counts })).body as
      { riders: (Person & { capacity: number })[]; restaurants: Person[]; customers: Person[] };

  const { rows } = await pool.query(`INSERT INTO users (role, name) VALUES ('admin', 'Test admin') RETURNING id`);
  const admin: Person = { id: rows[0].id, token: signToken(app, { id: rows[0].id, role: 'admin' }) };

  const stop = async () => { await app.close(); await closeQueue(); await Promise.all([pool.end(), redis.quit()]); };
  return { app, call, actors, admin, stop };
}

/** Riders whose load differs from what their offers and orders say. Must always be empty. */
export async function wrongLoads() {
  const { rows } = await pool.query(`
    SELECT * FROM (
      SELECT r.user_id, r.load, r.capacity, (coalesce(f.n, 0) + coalesce(o.n, 0))::int AS real
        FROM riders r
        LEFT JOIN (SELECT rider_id, count(*) AS n FROM offers WHERE status = 'PENDING' GROUP BY rider_id) f ON f.rider_id = r.user_id
        LEFT JOIN (SELECT rider_id, count(*) AS n FROM orders WHERE status IN ('READY', 'PICKED_UP') GROUP BY rider_id) o ON o.rider_id = r.user_id
    ) x WHERE load <> real OR real > capacity`);
  return rows;
}
