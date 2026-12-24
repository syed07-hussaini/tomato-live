import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { closeLeftBehind, leftBehind, offerBatch } from './batches.ts';
import { config } from './config.ts';
import { dispatchOrder, expireOffer, OFFER_SECONDS, overdueOffers, waitingOrders } from './offers.ts';
import { redis } from './redis.ts';

// The queue only wakes the worker up; Postgres holds the truth. A lost, repeated or late job cannot
// cause a wrong assignment, and recover() repairs anything a lost job left undone.
const NAME = 'dispatch';
type Job = { orderId: string } | { offerId: string };

const queue = new Queue<Job>(NAME, {
  connection: redis,
  defaultJobOptions: {
    attempts: 5, backoff: { type: 'exponential', delay: 200 }, removeOnComplete: true, removeOnFail: 500,
  },
});
queue.on('error', (err) => console.error('Queue error:', err.message));

/** Asks the worker to find a rider. Never fails the caller: the order is saved and recover() will find it. */
export async function requestDispatch(orderId: string) {
  try {
    await queue.add('dispatch', { orderId });
  } catch (err) {
    console.error(`Could not queue order ${orderId}; the recovery sweep will pick it up:`, err);
  }
}

async function dispatch(orderId: string) {
  const batch = await offerBatch(orderId); // null almost always: then the normal search runs
  const result = batch ?? await dispatchOrder(orderId);
  if (typeof result === 'string') return result;
  for (const offerId of 'offerIds' in result ? result.offerIds : [result.offerId]) {
    // 50 ms late on purpose: a job that ran early would find the offer still open and do nothing.
    await queue.add('expire', { offerId }, { delay: OFFER_SECONDS * 1000 + 50 });
  }
  return batch ? 'BATCHED' : 'OFFERED';
}

export async function handleJob(data: Job) {
  if ('orderId' in data) return dispatch(data.orderId);
  const orderId = await expireOffer(data.offerId);
  return orderId ? dispatch(orderId) : 'ALREADY_CLOSED';
}

/**
 * Runs every 2 s: closes overdue offers and retries every order that still has no rider.
 * It does the work itself instead of adding jobs, so it needs nothing from the queue and cannot flood it.
 */
export async function recover() {
  await eachOf(await overdueOffers(), expireOffer);
  await eachOf(await leftBehind(), closeLeftBehind);
  await eachOf(await waitingOrders(), dispatch);
}

/** Runs fn for every id, four at a time. One failure is logged and the rest continue. */
async function eachOf(ids: string[], fn: (id: string) => Promise<unknown>) {
  const next = ids.values(); // shared, so each id is taken once
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (const id of next) await fn(id).catch((err) => console.error(`Recovery of ${id} failed:`, err));
  }));
}

export function startDispatchWorker() {
  // The worker blocks while waiting for jobs, so it needs its own connection that retries forever.
  const connection = new Redis(config.REDIS_URL, { family: 0, maxRetriesPerRequest: null });
  const worker = new Worker<Job>(NAME, (job) => handleJob(job.data), { connection, concurrency: 8 });
  worker.on('error', (err) => console.error('Dispatch worker error:', err.message));
  worker.on('failed', (job, err) => console.error(`Job ${job?.name} failed (attempt ${job?.attemptsMade}):`, err.message));
  return { close: async () => { await worker.close(); await connection.quit(); } };
}

export const closeQueue = () => queue.close();
