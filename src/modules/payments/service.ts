import { query, withTransaction } from '../../lib/db.js';
import { notFound, unprocessable } from '../../lib/errors.js';
import { fromMinor } from '../../lib/money.js';
import { lockOrder } from '../orders/repository.js';
import { publishOrderChanged } from '../tracking/events.js';

export type PaymentOutcome = 'paid' | 'duplicate' | 'already_paid' | 'paid_after_cancellation';

/**
 * Applies a payment.succeeded event exactly once. Recording the event and marking
 * the order paid share a transaction, so a failure leaves neither and the
 * provider's retry starts clean.
 */
export async function applyPayment(event: { id: string; orderId: string; amount: number }): Promise<PaymentOutcome> {
  const outcome = await withTransaction<PaymentOutcome>(async (client) => {
    const order = await lockOrder(event.orderId, client);
    if (!order) throw notFound('Order not found', 'ORDER_NOT_FOUND');

    const recorded = await query(
      `INSERT INTO payment_events (id, type, order_id, amount_minor)
       VALUES ($1, 'payment.succeeded', $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [event.id, order.id, order.total_minor],
      client,
    );
    if (recorded.rowCount === 0) return 'duplicate';

    // Throwing rolls the event row back too, so only exact payments are ever recorded.
    if (event.amount !== fromMinor(order.total_minor)) {
      throw unprocessable(
        `Paid amount ${event.amount} does not match the order total ${fromMinor(order.total_minor)}`,
        'AMOUNT_MISMATCH',
      );
    }
    if (order.payment_status === 'PAID') return 'already_paid';

    await query(`UPDATE orders SET payment_status = 'PAID', updated_at = now() WHERE id = $1`, [order.id], client);
    return order.status === 'CANCELLED' ? 'paid_after_cancellation' : 'paid';
  });
  if (outcome === 'paid') publishOrderChanged(event.orderId);
  return outcome;
}
