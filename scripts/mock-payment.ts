// Plays the payment provider: signs a payment.succeeded event and sends it.
// Usage: npm run pay -- <order id> <amount in rupees> [api url]
import { randomUUID } from 'node:crypto';
import { sign } from '../src/webhook-signature.ts';

const [orderId, amount, url = 'http://localhost:4000'] = process.argv.slice(2);
const secret = process.env.PAYMENT_WEBHOOK_SECRET;
if (!orderId || !amount || !secret) {
  console.error('Usage: npm run pay -- <order id> <amount> [api url]   (needs PAYMENT_WEBHOOK_SECRET in .env)');
  process.exit(1);
}
const body = Buffer.from(JSON.stringify({
  id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: Number(amount) },
}));
const res = await fetch(`${url}/api/payments/webhook`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(secret, body) }, body,
});
console.log(res.status, await res.text());
