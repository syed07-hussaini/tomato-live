import { beat } from './health.ts';
import { redis } from './redis.ts';
import { onShutdown } from './shutdown.ts';

// The dispatch queue consumer is added here in M4. For now the worker only reports that it is alive.
await beat();
const timer = setInterval(() => beat().catch((err) => console.error('Heartbeat failed:', err.message)), 10_000);
console.log('Worker started');

onShutdown(async () => {
  clearInterval(timer);
  await redis.quit();
});
