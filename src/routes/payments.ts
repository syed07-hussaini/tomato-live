import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { config } from '../config.ts';
import { AppError } from '../errors.ts';
import { applyPayment } from '../payments.ts';
import { errors, text } from '../schemas.ts';
import { verify } from '../webhook-signature.ts';

const succeeded = z.object({
  id: text(200),
  type: z.literal('payment.succeeded'),
  data: z.object({ order_id: z.uuid(), amount: z.number().positive().max(1_000_000).describe('In rupees; must equal the order total') }),
});
const otherEvent = z.object({ id: text(200), type: z.string() });

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new AppError(400, 'BAD_REQUEST', 'The body is not valid JSON');
  }
}

export const paymentRoutes: FastifyPluginAsyncZod = async (app) => {
  // The signature covers the exact bytes sent, so these routes receive the raw body instead of parsed JSON.
  // This applies only inside this plugin.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.post('/api/payments/webhook', {
    schema: {
      tags: ['payments'], summary: 'Signed events from the payment provider',
      description: 'X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. '
        + 'Messages older than 5 minutes are refused. A repeated event id returns 200 and changes nothing.',
      headers: z.object({ 'x-signature': z.string() }),
      body: succeeded,
      response: {
        200: z.object({ received: z.literal(true), outcome: z.enum(['PAID', 'ALREADY_PAID', 'REFUND_DUE', 'IGNORED']), duplicate: z.boolean() }),
        ...errors(400, 401, 404, 409, 422, 503),
      },
    },
    // The schemas above are for the docs. Checking happens below, after the signature is verified.
    validatorCompiler: () => (value) => ({ value }),
  }, async (req) => {
    if (!config.PAYMENT_WEBHOOK_SECRET) throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', 'The webhook secret is not set');
    const raw: unknown = req.body;
    const signature = req.headers['x-signature'];
    if (!Buffer.isBuffer(raw) || !verify(config.PAYMENT_WEBHOOK_SECRET, raw, signature)) {
      throw new AppError(401, 'INVALID_SIGNATURE', 'The signature is missing, wrong or too old');
    }
    const body = parseJson(raw);
    const event = otherEvent.safeParse(body);
    if (event.success && event.data.type !== 'payment.succeeded') {
      return { received: true as const, outcome: 'IGNORED' as const, duplicate: false };
    }
    const payment = succeeded.safeParse(body);
    if (!payment.success) {
      const details = payment.error.issues.map((i) => ({ path: `body/${i.path.join('/')}`, message: i.message }));
      throw new AppError(400, 'VALIDATION_ERROR', 'Request is not valid', details);
    }
    const { id, data } = payment.data;
    const result = await applyPayment({ eventId: id, orderId: data.order_id, amount: data.amount });
    return { received: true as const, ...result };
  });
};
