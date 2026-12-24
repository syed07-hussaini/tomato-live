import { createHash } from 'node:crypto';
import { announceOrder } from './announce.ts';
import type { Actor } from './auth.ts';
import { updatePartner } from './batches.ts';
import { pool, withTransaction } from './db.ts';
import { requestDispatch } from './dispatch-queue.ts';
import { AppError } from './errors.ts';
import { releaseSlot, withdrawOffer } from './offers.ts';
import { assertTransition, type Status } from './order-state.ts';
import type { Location } from './schemas.ts';

const MAX_TOTAL_PAISE = 100_000_000; // 10 lakh rupees

export type Item = { name: string; quantity: number; price: number };
export type NewOrder = { restaurant_id: string; items: Item[]; drop?: Location | undefined };

type OrderRow = {
  id: string; customer_id: string; restaurant_id: string; rider_id: string | null;
  status: Status; payment_status: 'PENDING' | 'PAID' | 'REFUND_DUE'; items: Item[]; total_paise: number;
  drop_lat: number; drop_lng: number; request_hash: string; created_at: Date; updated_at: Date;
};

const toJson = (o: OrderRow) => ({
  id: o.id, status: o.status, total: o.total_paise / 100, payment_status: o.payment_status,
  customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id, items: o.items,
  drop: { lat: o.drop_lat, lng: o.drop_lng },
  created_at: o.created_at.toISOString(), updated_at: o.updated_at.toISOString(),
});

/** Only the people on the order, and admins, may see or change it. */
function assertParticipant(o: OrderRow, actor: Actor) {
  if (actor.role !== 'admin' && ![o.customer_id, o.restaurant_id, o.rider_id].includes(actor.id)) {
    throw new AppError(403, 'FORBIDDEN', 'This is not your order');
  }
}

/** Creates the order once per (customer, key). A repeat returns the first order with created = false. */
export async function createOrder(customerId: string, key: string, input: NewOrder) {
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const totalPaise = input.items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.quantity, 0);
  if (totalPaise > MAX_TOTAL_PAISE) throw new AppError(400, 'TOTAL_TOO_LARGE', 'The order total is above the limit');

  return withTransaction(async (tx) => {
    const people = await tx.query<{ id: string; role: string; lat: number | null; lng: number | null }>(
      'SELECT id, role, lat, lng FROM users WHERE id = ANY($1::uuid[])', [[customerId, input.restaurant_id]]);
    if (!people.rows.some((p) => p.id === input.restaurant_id && p.role === 'restaurant')) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'No restaurant with this id');
    }
    const home = people.rows.find((p) => p.id === customerId);
    const drop = input.drop ?? { lat: home?.lat, lng: home?.lng };
    if (drop.lat == null || drop.lng == null) {
      throw new AppError(400, 'DROP_REQUIRED', 'Send "drop": this account has no saved address');
    }

    // Two identical requests at once: the second waits here for the first to commit, then inserts nothing.
    const inserted = await tx.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, items, total_paise, drop_lat, drop_lng, idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [customerId, input.restaurant_id, JSON.stringify(input.items), totalPaise, drop.lat, drop.lng, key, hash]);
    if (inserted.rows[0]) {
      const order = inserted.rows[0];
      await tx.query(`INSERT INTO order_events (order_id, to_status, actor_id) VALUES ($1, 'PLACED', $2)`, [order.id, customerId]);
      return { created: true, order: toJson(order) };
    }

    const { rows: [existing] } = await tx.query<OrderRow>(
      'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key]);
    if (existing!.request_hash !== hash) {
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different order');
    }
    return { created: false, order: toJson(existing!) };
  });
}

export async function getOrder(id: string, actor: Actor) {
  const { rows: [order] } = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'No order with this id');
  assertParticipant(order, actor);
  return toJson(order);
}

export async function changeStatus(id: string, to: Status, actor: Actor) {
  const changed = await withTransaction(async (tx) => {
    // FOR UPDATE locks this order: parallel changes queue up, and each sees the result of the one before.
    const { rows: [order] } = await tx.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'No order with this id');
    assertParticipant(order, actor);
    assertTransition(order.status, to, actor.role);
    if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw new AppError(409, 'PAYMENT_REQUIRED', 'The order can be accepted only after payment succeeds');
    }
    if (to === 'PICKED_UP' && !order.rider_id) {
      throw new AppError(409, 'NO_RIDER', 'No rider is assigned to this order yet');
    }
    const refund = to === 'CANCELLED' && order.payment_status === 'PAID';
    const { rows: [updated] } = await tx.query<OrderRow>(
      'UPDATE orders SET status = $2, payment_status = $3, updated_at = now() WHERE id = $1 RETURNING *',
      [id, to, refund ? 'REFUND_DUE' : order.payment_status]);
    await tx.query('INSERT INTO order_events (order_id, from_status, to_status, actor_id) VALUES ($1, $2, $3, $4)',
      [id, order.status, to, actor.id]);
    // Give the rider's slot back in the same transaction, so load always matches the orders.
    if (to === 'CANCELLED') await withdrawOffer(tx, id);
    if (to === 'DELIVERED') await releaseSlot(tx, order.rider_id!);
    return toJson(updated!);
  });
  // Both after the commit, so whoever reacts can see the new status. The rider is found in the background.
  const [leftBehind] = await Promise.all([updatePartner(id, to), announceOrder(id), to === 'READY' && requestDispatch(id)]);
  if (leftBehind) await requestDispatch(leftBehind);
  return changed;
}
