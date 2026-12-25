import type { PoolClient } from 'pg';
import { announceOrder } from './announce.ts';
import { config } from './config.ts';
import { pool, withTransaction } from './db.ts';
import { AppError } from './errors.ts';
import { nearestRiders } from './rider-locations.ts';
import type { Location } from './schemas.ts';

// LOCK ORDER, everywhere: order -> its offer -> at most ONE rider.
// The rider is always last, so whoever holds a rider never waits for anything else. That makes a
// circle of waiting (a deadlock) impossible. Two orders of a batch are waited for only in id order.
//
// clock_timestamp() is the real current time. now() is when the transaction STARTED, so a request
// that waited for a lock could use it to slip past a deadline.

export const OFFER_SECONDS = 30;
export const REJECT_COOLDOWN_SECONDS = 60;

type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';

class RiderFull extends Error {}

export const lockOrder = async (tx: PoolClient, orderId: string) =>
  (await tx.query<{ status: string; rider_id: string | null }>(
    'SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];

/** Gives one slot back. Call it only after the offer or order changed state in the same transaction. */
export const releaseSlot = (tx: PoolClient, riderId: string) =>
  tx.query('UPDATE riders SET load = load - 1 WHERE user_id = $1', [riderId]);

/**
 * Offers a READY order to the best available rider.
 * Safe to run twice, or at the same time as anything else: the locked order decides.
 */
export async function dispatchOrder(orderId: string): Promise<{ offerId: string; riderId: string } | 'NOT_WAITING' | 'NO_RIDER'> {
  const { rows: [order] } = await pool.query<{ lat: number; lng: number }>(
    `SELECT u.lat, u.lng FROM orders o JOIN users u ON u.id = o.restaurant_id
     WHERE o.id = $1 AND o.status = 'READY' AND o.rider_id IS NULL`, [orderId]);
  if (!order) return 'NOT_WAITING';

  // A first look without locks. offerTo() checks everything that matters again under lock.
  const candidates = await candidatesFor(orderId, order);
  for (const { rider_id: riderId } of candidates) {
    const result = await offerTo(orderId, riderId);
    if (result === 'NOT_WAITING') return result;
    if (result !== 'UNAVAILABLE') return { offerId: result.offerId, riderId };
  }
  return 'NO_RIDER';
}

export type Candidate = { rider_id: string; asked: number; load: number; capacity: number; meters: number };

/** Online riders in range with a free slot, in the order they should be asked. */
export async function candidatesFor(orderId: string, restaurant: Location, db: PoolClient | typeof pool = pool): Promise<Candidate[]> {
  const nearby = await nearestRiders(restaurant, config.DISPATCH_RADIUS_METERS);
  const { rows } = await db.query<Omit<Candidate, 'meters'> & { position: number }>(
    `SELECT r.user_id AS rider_id, r.load, r.capacity, count(past.id)::int AS asked, near.position::int AS position
       FROM unnest($1::uuid[]) WITH ORDINALITY AS near(id, position)
       JOIN riders r ON r.user_id = near.id
       LEFT JOIN offers past ON past.rider_id = r.user_id AND past.order_id = $2
      WHERE r.load < r.capacity
      GROUP BY r.user_id, near.position
      ORDER BY count(past.id), near.position -- asked least often for this order, then nearest
    `, [nearby.map((r) => r.riderId), orderId]);
  return rows.map(({ position, ...r }) => ({ ...r, meters: nearby[position - 1]!.meters }));
}

/**
 * One rider, one transaction. If the rider turns out to be full everything rolls back, which also frees
 * the rider's lock. (Postgres can keep a row locked even when an UPDATE finds nothing to change, so
 * trying a second rider in the same transaction could deadlock.)
 */
async function offerTo(orderId: string, riderId: string): Promise<{ offerId: string } | 'NOT_WAITING' | 'UNAVAILABLE'> {
  try {
    return await withTransaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (order?.status !== 'READY' || order.rider_id) return 'NOT_WAITING';
      const { rows: [history] } = await tx.query<{ live: boolean | null; refused: boolean | null }>(
        `SELECT bool_or(status IN ('PENDING', 'ACCEPTED')) AS live,
                bool_or(rider_id = $2 AND status = 'REJECTED'
                        AND responded_at > clock_timestamp() - make_interval(secs => $3)) AS refused
           FROM offers WHERE order_id = $1`, [orderId, riderId, REJECT_COOLDOWN_SECONDS]);
      if (history?.live) return 'NOT_WAITING';
      if (history?.refused) return 'UNAVAILABLE';

      const { rows: [offer] } = await tx.query<{ id: string }>(
        `INSERT INTO offers (order_id, rider_id, expires_at)
         VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3)) RETURNING id`, [orderId, riderId, OFFER_SECONDS]);
      const reserved = await tx.query('UPDATE riders SET load = load + 1 WHERE user_id = $1 AND load < capacity', [riderId]);
      if (!reserved.rowCount) throw new RiderFull(); // undoes the offer too
      return { offerId: offer!.id };
    });
  } catch (err) {
    if (err instanceof RiderFull) return 'UNAVAILABLE';
    throw err;
  }
}

type LockedOffer = { order_id: string; rider_id: string; status: OfferStatus; in_time: boolean; partner_id: string | null; partner_left: boolean };

/**
 * Locks the order, then the offer, and hands both to fn. With `andPartner` the other order of a batch is locked too,
 * always in id order, so that nobody can hold the two the other way round.
 */
export async function withLockedOffer<T>(
  offerId: string,
  fn: (tx: PoolClient, offer: LockedOffer) => Promise<T>,
  riderId?: string,
  andPartner = false,
): Promise<T> {
  // An offer never changes its order or rider, and an open one never its batch, so this can be read before locking.
  const { rows: [found] } = await pool.query<{ order_id: string; rider_id: string; partner_id: string | null }>(
    `SELECT f.order_id, f.rider_id, p.order_id AS partner_id
       FROM offers f LEFT JOIN offers p ON p.batch_id = f.batch_id AND p.id <> f.id WHERE f.id = $1`, [offerId]);
  if (!found || (riderId && found.rider_id !== riderId)) {
    throw new AppError(404, 'OFFER_NOT_FOUND', 'This rider has no such offer');
  }
  return withTransaction(async (tx) => {
    const ids = andPartner && found.partner_id ? [found.order_id, found.partner_id].sort() : [found.order_id];
    const orders = new Map<string, Awaited<ReturnType<typeof lockOrder>>>();
    for (const id of ids) orders.set(id, await lockOrder(tx, id));
    const partner = found.partner_id ? orders.get(found.partner_id) : undefined;
    const partnerLeft = partner?.rider_id === found.rider_id && (partner.status === 'PICKED_UP' || partner.status === 'DELIVERED');
    const { rows: [offer] } = await tx.query<{ status: OfferStatus; in_time: boolean }>(
      'SELECT status, expires_at > clock_timestamp() AS in_time FROM offers WHERE id = $1 FOR UPDATE', [offerId]);
    return fn(tx, { ...found, ...offer!, partner_left: partnerLeft });
  });
}

const closed = (status: OfferStatus) => new AppError(409, `OFFER_${status}`, `The offer is no longer open: ${status.toLowerCase()}`);

/** Assigns the order to the rider. Repeating a successful accept returns the same result. */
export async function acceptOffer(riderId: string, offerId: string) {
  let partnerId: string | null = null;
  const result = await withLockedOffer(offerId, async (tx, offer) => {
    const accepted = { offer_id: offerId, order_id: offer.order_id, status: 'ACCEPTED' as const };
    partnerId = offer.partner_id;
    if (offer.status === 'ACCEPTED') return accepted;
    if (offer.status !== 'PENDING') throw closed(offer.status);
    if (!offer.in_time) throw closed('EXPIRED');
    if (offer.partner_left) throw closed('CANCELLED'); // the rider is on the way with the other order: no turning back

    // The slot was reserved when the offer was made, so load does not change here.
    await tx.query(`UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp() WHERE id = $1`, [offerId]);
    // The status stays READY: only the status endpoint moves an order through its states.
    const assigned = await tx.query(
      `UPDATE orders SET rider_id = $2, updated_at = now() WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
      [offer.order_id, riderId]);
    if (!assigned.rowCount) throw new AppError(409, 'ORDER_NOT_AVAILABLE', 'The order can no longer be assigned');
    return accepted;
  }, riderId, true);
  await announceOrder(result.order_id); // the customer now has a rider to follow
  if (partnerId) await announceOrder(partnerId); // and the other customer of a batch gets a new ETA
  return result;
}

/** The rider says no. Returns the order that needs another rider. */
export async function rejectOffer(riderId: string, offerId: string) {
  return withLockedOffer(offerId, async (tx, offer) => {
    const rejected = { offer_id: offerId, order_id: offer.order_id, status: 'REJECTED' as const };
    if (offer.status === 'REJECTED') return rejected;
    if (offer.status !== 'PENDING') throw closed(offer.status);
    if (!offer.in_time) throw closed('EXPIRED');
    await tx.query(`UPDATE offers SET status = 'REJECTED', responded_at = clock_timestamp() WHERE id = $1`, [offerId]);
    await releaseSlot(tx, riderId);
    return rejected;
  }, riderId);
}

/** Closes an unanswered offer after its 30 seconds. Returns the order id if this call closed it, otherwise null. */
export async function expireOffer(offerId: string): Promise<string | null> {
  return withLockedOffer(offerId, async (tx, offer) => {
    if (offer.status !== 'PENDING' || offer.in_time) return null;
    await tx.query(`UPDATE offers SET status = 'EXPIRED', responded_at = clock_timestamp() WHERE id = $1`, [offerId]);
    await releaseSlot(tx, offer.rider_id);
    return offer.order_id;
  });
}

/** Part of cancelling an order. The caller already holds the order lock. */
export async function withdrawOffer(tx: PoolClient, orderId: string) {
  const { rows: [offer] } = await tx.query<{ rider_id: string }>(
    `UPDATE offers SET status = 'CANCELLED', responded_at = clock_timestamp()
     WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED') RETURNING rider_id`, [orderId]);
  if (offer) await releaseSlot(tx, offer.rider_id);
}

export async function openOffers(riderId: string) {
  const { rows } = await pool.query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id, order_id FROM offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`, [riderId]);
  return rows;
}

/** Offers whose 30 seconds are over but which nobody closed, for example because the worker was down. */
export async function overdueOffers(): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= clock_timestamp() ORDER BY expires_at LIMIT 500`);
  return rows.map((r) => r.id);
}

/**
 * Orders that still need a rider, oldest first. Taking the least recently tried ones means orders that
 * nobody can deliver never block the others. SKIP LOCKED leaves out orders that are being handled right now.
 */
export async function waitingOrders(): Promise<string[]> {
  const { rows } = await pool.query<{ id: string; created_at: Date }>(
    `UPDATE orders SET dispatch_tried_at = now() WHERE id IN (
       SELECT o.id FROM orders o
        WHERE o.status = 'READY' AND o.rider_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
        ORDER BY o.dispatch_tried_at NULLS FIRST, o.created_at LIMIT 500 FOR UPDATE SKIP LOCKED)
     RETURNING id, created_at`);
  return rows.sort((a, b) => a.created_at.getTime() - b.created_at.getTime()).map((r) => r.id);
}
