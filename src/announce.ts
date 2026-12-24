import { redis } from './redis.ts';

// Redis Pub/Sub channels. A message reaches every API process that listens at that moment and is then gone.
export const orderChannel = (orderId: string) => `order-changed:${orderId}`;
export const riderChannel = (riderId: string) => `rider-moved:${riderId}`;

/**
 * Tells every API process that an order changed. Call it only after the commit.
 * Never fails the caller: the change is saved, and trackers re-read their orders every 30 seconds anyway.
 */
export async function announceOrder(orderId: string) {
  try {
    await redis.publish(orderChannel(orderId), '');
  } catch (err) {
    console.error(`Could not announce order ${orderId}; trackers will see it on their next refresh:`, err);
  }
}
