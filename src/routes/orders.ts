import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireRole } from '../auth.ts';
import { STATUSES } from '../order-state.ts';
import { changeStatus, createOrder, getOrder } from '../orders.ts';
import { bearer, errors, location, text } from '../schemas.ts';

const wholePaise = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
const item = z.object({
  name: text(200),
  quantity: z.number().int().min(1).max(50).default(1),
  price: z.number().positive().max(100_000).refine(wholePaise, 'At most 2 decimals').describe('Price of one, in rupees'),
});
const order = z.object({
  id: z.uuid(), status: z.enum(STATUSES), total: z.number().describe('In rupees'),
  payment_status: z.enum(['PENDING', 'PAID', 'REFUND_DUE']),
  customer_id: z.uuid(), restaurant_id: z.uuid(), rider_id: z.uuid().nullable(),
  items: z.array(item), drop: location, created_at: z.string(), updated_at: z.string(),
});
const params = z.object({ id: z.uuid() });

export const orderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/api/orders', {
    onRequest: requireRole('customer'),
    config: { limit: 'orders' },
    schema: {
      tags: ['orders'], summary: 'Place an order', security: bearer,
      description: 'Repeating a request with the same Idempotency-Key returns the first order (200) instead of creating another.',
      headers: z.looseObject({ 'idempotency-key': z.string().trim().min(1).max(200) }),
      body: z.object({
        restaurant_id: z.uuid(), items: z.array(item).min(1).max(50),
        drop: location.optional().describe('Delivery point. Defaults to the address saved on the account.'),
      }),
      response: { 200: order, 201: order, ...errors(400, 401, 403, 404, 422, 429) },
    },
  }, async (req, reply) => {
    const { created, order } = await createOrder(req.user.id, req.headers['idempotency-key'], req.body);
    return reply.code(created ? 201 : 200).send(order);
  });

  app.get('/api/orders/:id', {
    onRequest: requireRole(),
    schema: {
      tags: ['orders'], summary: 'Get an order you are part of', security: bearer, params,
      response: { 200: order, ...errors(400, 401, 403, 404, 429) },
    },
  }, async (req) => getOrder(req.params.id, req.user));

  app.post('/api/orders/:id/status', {
    onRequest: requireRole(),
    schema: {
      tags: ['orders'], summary: 'Move an order to its next status', security: bearer, params,
      description: 'PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. The customer can cancel until ACCEPTED, '
        + 'the restaurant until READY, an admin until PICKED_UP.',
      body: z.object({ status: z.enum(STATUSES) }),
      response: { 200: order, ...errors(400, 401, 403, 404, 409, 429) },
    },
  }, async (req) => changeStatus(req.params.id, req.body.status, req.user));
};
