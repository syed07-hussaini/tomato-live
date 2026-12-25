import pg from 'pg';
import { config } from './config.ts';

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5000,
});

// An idle connection can drop (database restart). Without this listener Node would crash.
pool.on('error', (err) => console.error('Postgres idle client error:', err.message));

/**
 * For questions that may never change anything and never hold up the real work: Postgres itself refuses writes on these
 * connections and stops a query after a second. A separate pool, so a slow one cannot take a connection from dispatch.
 */
export const readPool = new pg.Pool({
  connectionString: config.DATABASE_URL, max: 4, connectionTimeoutMillis: 1000, allowExitOnIdle: true,
  options: '-c default_transaction_read_only=on -c statement_timeout=1000',
});
readPool.on('error', (err) => console.error('Idle read-only Postgres connection failed:', err.message));

/** Runs fn in one transaction: everything commits together, or nothing does. */
export async function withTransaction<T>(fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    // If even ROLLBACK fails, the connection is unusable: destroy it, don't reuse it.
    await client.query('ROLLBACK').catch((e: Error) => { broken = e; });
    throw err;
  } finally {
    client.release(broken);
  }
}
