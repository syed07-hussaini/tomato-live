import type { PoolClient } from 'pg';
import { announceOrder } from './announce.ts';
import { config } from './config.ts';
import { pool, withTransaction } from './db.ts';
import { AppError } from './errors.ts';
import { etaSeconds, sharedEtaSeconds, travelSeconds } from './eta.ts';
import { candidatesFor, lockOrder, OFFER_SECONDS, releaseSlot, withLockedOffer, type Candidate } from './offers.ts';
import { getRiderLocation } from './rider-locations.ts';
import type { Location } from './schemas.ts';

// A batch is two ORDINARY offers to one rider that know about each other. Each still owns exactly one slot of the
// rider, so accepting, refusing, expiring and cancelling work as for any offer, also when BATCHING is switched off.
//   pair: neither order has a rider yet. Both offers are made together.
//   join: the rider has accepted order A and not collected it. Order B gets an offer that is linked to A's.
// This runs before the normal search in offers.ts. Whenever it returns null, that search does its usual work.

type Order = { id: string; restaurant: Location; drop: Location };
type Partner = Order & { rider_id: string | null };

/** Never fails and never blocks normal dispatch: any problem here means "no batch". */
export async function offerBatch(orderId: string): Promise<{ offerIds: string[]; riderId: string } | null> {
  if (!config.BATCHING) return null;
  try {
    return await findBatch(orderId);
  } catch (err) {
    console.error(`Batching order ${orderId} failed, continuing without:`, err);
    return null;
  }
}

async function findBatch(orderId: string) {
  // A first look without locks, as in dispatchOrder(). save() checks everything again under lock.
  const { rows: [restaurant] } = await pool.query<Location>(
    `SELECT u.lat, u.lng FROM orders o JOIN users u ON u.id = o.restaurant_id
      WHERE o.id = $1 AND o.status = 'READY' AND o.rider_id IS NULL`, [orderId]);
  if (!restaurant) return null;
  // Riders first: when there are none, many orders wait and are retried every 2 s, so this has to end early.
  const candidates = await candidatesFor(orderId, restaurant);
  const riders = allowedRiders(candidates);
  if (!riders.length) return null;
  const [order, partners] = await findPartners(orderId, restaurant);
  if (!order || !partners.length) return null;
  const nearest = await getRiderLocation(candidates[0]!.rider_id);
  if (!nearest) return null;
  const direct = etaSeconds(nearest, order.restaurant, order.drop, false); // what normal dispatch would give this customer

  const options: { first: Order; second: Order; partner: Partner; riderId: string; delay: number }[] = [];
  for (const partner of partners) {
    // A pair goes only to the first choice. A join can go only to the rider who has the other order.
    const rider = partner.rider_id ? riders.find((r) => r.rider_id === partner.rider_id) : riders.find((r) => r === candidates[0]);
    if (!rider || rider.capacity < 2 || rider.load !== (partner.rider_id ? 1 : 0)) continue;
    const at = rider === candidates[0] ? nearest : await getRiderLocation(rider.rider_id);
    if (!at) continue;
    const route = planRoute(at, { ...order, direct }, { ...partner, direct: etaSeconds(at, partner.restaurant, partner.drop, false) });
    if (route) options.push({ ...route, partner, riderId: rider.rider_id });
  }
  options.sort((a, b) => a.delay - b.delay);
  for (const o of options.slice(0, 3)) {
    // In a pair the other order must not skip a closer rider either.
    if (!o.partner.rider_id) {
      const forPartner = allowedRiders(await candidatesFor(o.partner.id, o.partner.restaurant));
      if (!forPartner.some((r) => r.rider_id === o.riderId)) continue;
    }
    const offerIds = await save(order.id, o);
    if (offerIds) return { offerIds, riderId: o.riderId };
  }
  return null;
}

/**
 * NEAREST RIDER RULE. Only the rider normal dispatch would ask first, or one who reaches the restaurant at most
 * BATCH_MAX_EXTRA_PICKUP_SECONDS later (0 = nobody else). Someone already asked about this order is left to normal dispatch.
 */
function allowedRiders(candidates: Candidate[]): Candidate[] {
  const first = candidates[0];
  return candidates.filter((c) => c.asked === 0
    && (c === first || travelSeconds(c.meters) - travelSeconds(first!.meters) <= config.BATCH_MAX_EXTRA_PICKUP_SECONDS));
}

/** The better of the two delivery orders, or null if the orders do not fit together. `direct` is each customer's ETA without batching. */
export function planRoute(rider: Location, a: Order & { direct: number }, b: Order & { direct: number }) {
  const [near, far] = travelSeconds(rider, a.restaurant) <= travelSeconds(rider, b.restaurant) ? [a, b] : [b, a];
  const separately = travelSeconds(a.restaurant, a.drop) + travelSeconds(b.restaurant, b.drop);
  let best: { first: Order; second: Order; delay: number } | null = null;
  for (const [first, second] of [[a, b], [b, a]] as const) {
    // Longer than two separate trips means opposite directions.
    const together = travelSeconds(near.restaurant, far.restaurant) + travelSeconds(far.restaurant, first.drop) + travelSeconds(first.drop, second.drop);
    const [one, two] = sharedEtaSeconds(rider, [{ ...first, pickedUp: false }, { ...second, pickedUp: false }]) as [number, number];
    const delays = [one - first.direct, two - second.direct];
    if (together > separately || Math.max(...delays) > config.BATCH_MAX_DELAY_MINUTES * 60) continue;
    const delay = delays[0]! + delays[1]!;
    if (!best || delay < best.delay) best = { first, second, delay };
  }
  return best;
}

/** The order, if it is waiting, and the orders it might travel with. An order gets one chance to be in a batch. */
async function findPartners(orderId: string, near: Location): Promise<[Order | undefined, Partner[]]> {
  const { rows } = await pool.query(
    `WITH ready AS (
       SELECT o.id, o.rider_id, o.created_at, o.drop_lat, o.drop_lng, u.lat, u.lng,
              EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.batch_id IS NOT NULL) AS tried,
              EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING') AS asking
         FROM orders o JOIN users u ON u.id = o.restaurant_id
        WHERE o.status = 'READY' AND abs(u.lat - $3) <= $2 / 111000.0 AND abs(u.lng - $4) * cos(radians($3)) <= $2 / 111000.0)
     SELECT * FROM ready WHERE NOT tried AND NOT asking AND (id <> $1 OR rider_id IS NULL)
      ORDER BY id = $1 DESC, created_at LIMIT 21`, [orderId, config.BATCH_MAX_RESTAURANT_METERS, near.lat, near.lng]);
  const orders: Partner[] = rows.map((r) => ({
    id: r.id, rider_id: r.rider_id, restaurant: { lat: r.lat, lng: r.lng }, drop: { lat: r.drop_lat, lng: r.drop_lng },
  }));
  return orders[0]?.id === orderId ? [orders[0], orders.slice(1)] : [undefined, []];
}

class NoRoom extends Error {}

/**
 * Makes the batch: link, offers and slots in one transaction, all or nothing.
 * Lock order is the usual order -> offer -> rider. The second order is only TRIED (SKIP LOCKED), never waited for,
 * so two workers can never wait for each other's orders. Whoever does not get the lock makes a normal offer.
 */
async function save(orderId: string, { first, partner, riderId }: { first: Order; partner: Partner; riderId: string }): Promise<string[] | null> {
  const join = partner.rider_id !== null;
  try {
    return await withTransaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      const { rows: [other] } = await tx.query<{ status: string; rider_id: string | null }>(
        'SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE SKIP LOCKED', [partner.id]);
      if (order?.status !== 'READY' || order.rider_id || other?.status !== 'READY' || other.rider_id !== partner.rider_id) return null;

      const { rows: past } = await tx.query<{ id: string; order_id: string; rider_id: string; status: string; batch_id: string | null }>(
        'SELECT id, order_id, rider_id, status, batch_id FROM offers WHERE order_id = ANY($1::uuid[])', [[orderId, partner.id]]);
      const askable = (id: string) => !past.some((o) => o.order_id === id && (o.status === 'PENDING' || o.status === 'ACCEPTED' || o.rider_id === riderId));
      const held = past.find((o) => o.order_id === partner.id && o.status === 'ACCEPTED' && o.rider_id === riderId);
      if (past.some((o) => o.batch_id) || !askable(orderId) || (join ? !held : !askable(partner.id))) return null;

      const { rows: [batch] } = await tx.query<{ id: string }>('INSERT INTO batches (rider_id) VALUES ($1) RETURNING id', [riderId]);
      const position = (id: string) => (first.id === id ? 1 : 2);
      if (join) await tx.query('UPDATE offers SET batch_id = $2, batch_position = $3 WHERE id = $1', [held!.id, batch!.id, position(partner.id)]);
      const offerIds: string[] = [];
      for (const id of join ? [orderId] : [orderId, partner.id]) {
        const { rows: [offer] } = await tx.query<{ id: string }>(
          `INSERT INTO offers (order_id, rider_id, expires_at, batch_id, batch_position)
           VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3), $4, $5) RETURNING id`,
          [id, riderId, OFFER_SECONDS, batch!.id, position(id)]);
        offerIds.push(offer!.id);
      }
      // One slot per offer. The exact load also proves the rider carries nothing we did not plan for.
      const reserved = await tx.query('UPDATE riders SET load = load + $2 WHERE user_id = $1 AND load = $3 AND capacity >= 2',
        [riderId, offerIds.length, join ? 1 : 0]);
      if (!reserved.rowCount) throw new NoRoom(); // undoes everything
      return offerIds;
    });
  } catch (err) {
    if (err instanceof NoRoom) return null;
    throw err;
  }
}

// --- What the rider sees ---

type Part = { offer_id: string; order_id: string; status: string; open: boolean };
const readParts = async (db: PoolClient | typeof pool, batchId: string, riderId: string, lock = '') =>
  (await db.query<Part>(
    `SELECT id AS offer_id, order_id, status, status = 'PENDING' AND expires_at > clock_timestamp() AS open
       FROM offers WHERE batch_id = $1 AND rider_id = $2 ORDER BY batch_position ${lock}`, [batchId, riderId])).rows;

/** Batches with at least one offer waiting for an answer. Orders are listed in delivery order. */
export async function openBatches(riderId: string) {
  const { rows } = await pool.query<{ batch_id: string; expires_at: Date; orders: { offer_id: string; order_id: string; status: 'PENDING' | 'ACCEPTED' }[] }>(
    `SELECT batch_id, min(expires_at) FILTER (WHERE status = 'PENDING') AS expires_at,
            json_agg(json_build_object('offer_id', id, 'order_id', order_id, 'status', status) ORDER BY batch_position) AS orders
       FROM offers
      WHERE rider_id = $1 AND batch_id IN (SELECT batch_id FROM offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp())
      GROUP BY batch_id
     HAVING bool_and(status = 'ACCEPTED' OR (status = 'PENDING' AND expires_at > clock_timestamp()))
      ORDER BY 2`, [riderId]);
  return rows.map((b) => ({ ...b, expires_at: b.expires_at.toISOString() }));
}

/** Takes every order of the batch, or none. Repeating a successful accept returns the same result. */
export async function acceptBatch(riderId: string, batchId: string) {
  const found = await readParts(pool, batchId, riderId);
  if (found.length < 2) throw new AppError(404, 'BATCH_NOT_FOUND', 'This rider has no such batch');
  const accepted = await withTransaction(async (tx) => {
    // Two orders are waited for here, so always in id order: nobody can hold them the other way round.
    const orders = [];
    for (const id of found.map((p) => p.order_id).sort()) orders.push(await lockOrder(tx, id));
    const parts = await readParts(tx, batchId, riderId, 'FOR UPDATE');
    if (parts.every((p) => p.status === 'ACCEPTED')) return parts;
    const possible = parts.every((p) => p.open || p.status === 'ACCEPTED') && orders.every((o) => o!.status === 'READY');
    if (!possible) throw new AppError(409, 'BATCH_NOT_AVAILABLE', 'One of the orders is no longer available. Answer the other offer by itself');
    for (const p of parts.filter((p) => p.open)) {
      await tx.query(`UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp() WHERE id = $1`, [p.offer_id]);
      const assigned = await tx.query(
        `UPDATE orders SET rider_id = $2, updated_at = now() WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`, [p.order_id, riderId]);
      if (!assigned.rowCount) throw new AppError(409, 'BATCH_NOT_AVAILABLE', 'One of the orders can no longer be assigned');
    }
    return parts;
  });
  await Promise.all(accepted.map((p) => announceOrder(p.order_id)));
  return { batch_id: batchId, status: 'ACCEPTED' as const, orders: accepted.map(({ offer_id, order_id }) => ({ offer_id, order_id })) };
}

// --- When the other order changes ---

/**
 * After an order changed: its partner's customer needs a new ETA. If the rider has collected this order and not yet
 * answered the other offer, that offer is closed, because the rider must not turn back.
 * Returns the order that needs another rider, if any. Never fails the caller: leftBehind() finds what is missed here.
 */
export async function updatePartner(orderId: string, status: string): Promise<string | null> {
  try {
    const { rows: [partner] } = await pool.query<{ order_id: string; offer_id: string; status: string }>(
      `SELECT p.order_id, p.id AS offer_id, p.status FROM offers mine JOIN offers p ON p.batch_id = mine.batch_id AND p.id <> mine.id
        WHERE mine.order_id = $1 AND mine.batch_id IS NOT NULL`, [orderId]);
    if (!partner) return null;
    await announceOrder(partner.order_id);
    return status === 'PICKED_UP' && partner.status === 'PENDING' ? await closeLeftBehind(partner.offer_id) : null;
  } catch (err) {
    console.error(`Could not update the partner of order ${orderId}; the recovery sweep will:`, err);
    return null;
  }
}

export async function closeLeftBehind(offerId: string): Promise<string | null> {
  return withLockedOffer(offerId, async (tx, offer) => {
    if (offer.status !== 'PENDING') return null;
    await tx.query(`UPDATE offers SET status = 'CANCELLED', responded_at = clock_timestamp() WHERE id = $1`, [offerId]);
    await releaseSlot(tx, offer.rider_id);
    return offer.order_id;
  });
}

/** Open offers whose rider has already left with the other order, for example because the API died in between. */
export async function leftBehind(): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT f.id FROM offers f JOIN offers p ON p.batch_id = f.batch_id AND p.id <> f.id JOIN orders o ON o.id = p.order_id
      WHERE f.status = 'PENDING' AND f.batch_id IS NOT NULL AND o.rider_id = f.rider_id AND o.status IN ('PICKED_UP', 'DELIVERED')`);
  return rows.map((r) => r.id);
}
