import { beat } from './health.ts';
import { redis } from './redis.ts';
import { sweepSilentRiders } from './rider-locations.ts';
import { onShutdown } from './shutdown.ts';

/** Repeats a job, never overlapping itself. One failure is logged and the next run still happens. */
function every(ms: number, name: string, job: () => Promise<unknown>) {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await job();
    } catch (err) {
      console.error(`${name} failed:`, err);
    } finally {
      running = false;
    }
  }, ms);
}

await beat();
const timers = [
  every(10_000, 'Heartbeat', beat),
  every(5_000, 'Offline sweep', async () => {
    const silent = await sweepSilentRiders();
    if (silent.length) console.log(`${silent.length} rider(s) went offline`);
  }),
];
console.log('Worker started');

onShutdown(async () => {
  timers.forEach(clearInterval);
  await redis.quit();
});
