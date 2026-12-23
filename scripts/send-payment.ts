/**
 * Mock payment provider: sends a signed payment.succeeded webhook for an order.
 * Usage: npm run pay -- <order_id> <amount> [event_id]
 */
import { randomUUID } from 'node:crypto';
import { env } from '../src/config/env.js';
import { signPayload } from '../src/modules/payments/signature.js';

const [orderId, amount, eventId = `evt_${randomUUID()}`] = process.argv.slice(2);
if (!orderId || !amount) {
  console.error('Usage: npm run pay -- <order_id> <amount> [event_id]');
  process.exit(1);
}

const baseUrl = process.env.BASE_URL ?? `http://localhost:${env.PORT}`;
const body = JSON.stringify({
  id: eventId,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount: Number(amount) },
});
const res = await fetch(`${baseUrl}/api/payments/webhook`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-signature': signPayload(env.PAYMENT_WEBHOOK_SECRET, body) },
  body,
});
console.log(res.status, await res.text());
process.exit(res.ok ? 0 : 1);
