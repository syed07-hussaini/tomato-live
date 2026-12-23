import { pool } from './db.ts';
import { redis } from './redis.ts';

const HEARTBEAT_KEY = 'worker:heartbeat';

/** The worker calls this every 10 s. The key expires after 30 s, so a dead worker shows as "down". */
export const beat = () => redis.set(HEARTBEAT_KEY, Date.now(), 'EX', 30);

export async function checkHealth() {
  const [db, cache] = await Promise.allSettled([pool.query('SELECT 1'), redis.get(HEARTBEAT_KEY)]);
  const up = (ok: boolean) => (ok ? ('up' as const) : ('down' as const));
  return {
    postgres: up(db.status === 'fulfilled'),
    redis: up(cache.status === 'fulfilled'),
    worker: up(cache.status === 'fulfilled' && cache.value !== null),
  };
}
