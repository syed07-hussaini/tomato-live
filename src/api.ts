import { buildApp } from './app.ts';
import { config } from './config.ts';
import { pool } from './db.ts';
import { migrate } from './migrate.ts';
import { redis } from './redis.ts';
import { onShutdown } from './shutdown.ts';

await migrate();
const app = await buildApp();
onShutdown(async () => {
  await app.close();
  await Promise.all([pool.end(), redis.quit()]);
});
await app.listen({ port: config.PORT, host: '0.0.0.0' });
