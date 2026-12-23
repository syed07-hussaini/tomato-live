import { withTransaction } from './db.ts';
import { AppError } from './errors.ts';

export type Payment = { eventId: string; orderId: string; amount: number };
export type Outcome = 'PAID' | 'ALREADY_PAID' | 'REFUND_DUE';

/** Applies one verified payment event. Everything commits together, so a crash halfway is safe to retry. */
export async function applyPayment({ eventId, orderId, amount }: Payment): Promise<{ outcome: Outcome; duplicate: boolean }> {
  const amountPaise = Math.round(amount * 100);
  return withTransaction(async (tx) => {
    // Lock the order first: every event for the same order, repeats included, is handled one at a time.
    const { rows: [order] } = await tx.query<{ status: string; payment_status: string; total_paise: number }>(
      'SELECT status, payment_status, total_paise FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'No order with this id');

    const { rows: [seen] } = await tx.query<{ outcome: Outcome; order_id: string }>(
      'SELECT outcome, order_id FROM payment_events WHERE id = $1', [eventId]);
    if (seen) {
      if (seen.order_id !== orderId) throw new AppError(409, 'EVENT_ID_REUSED', 'This event id belongs to another order');
      return { outcome: seen.outcome, duplicate: true };
    }
    if (amountPaise !== order.total_paise) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'The amount paid is not the order total');
    }

    // Money that arrives for a cancelled order, or a second time, must not change what happens to the order.
    const outcome: Outcome = order.payment_status !== 'PENDING' ? 'ALREADY_PAID'
      : order.status === 'CANCELLED' ? 'REFUND_DUE' : 'PAID';
    const { rowCount } = await tx.query(
      `INSERT INTO payment_events (id, order_id, amount_paise, outcome) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`, [eventId, orderId, amountPaise, outcome]);
    // Only possible if the same event id arrived for two different orders at the same moment.
    if (!rowCount) throw new AppError(409, 'EVENT_ID_REUSED', 'This event id belongs to another order');
    if (outcome !== 'ALREADY_PAID') {
      await tx.query('UPDATE orders SET payment_status = $2, updated_at = now() WHERE id = $1', [orderId, outcome]);
    }
    return { outcome, duplicate: false };
  });
}
