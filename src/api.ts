import { buildApp } from './app.ts';
import { seedAdmin } from './auth.ts';
import { config } from './config.ts';
import { pool } from './db.ts';
import { closeQueue } from './dispatch-queue.ts';
import { migrate } from './migrate.ts';
import { redis } from './redis.ts';
import { onShutdown } from './shutdown.ts';

await migrate();
await seedAdmin();
const app = await buildApp();
onShutdown(async () => {
  await app.close();
  await closeQueue();
  await Promise.all([pool.end(), redis.quit()]);
});
await app.listen({ port: config.PORT, host: '0.0.0.0' });
