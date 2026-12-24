import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireRole, type Actor } from '../auth.ts';
import { acceptBatch, openBatches } from '../batches.ts';
import { requestDispatch } from '../dispatch-queue.ts';
import { AppError } from '../errors.ts';
import { acceptOffer, openOffers, rejectOffer } from '../offers.ts';
import { getRiderLocation, savePings } from '../rider-locations.ts';
import { bearer, errors, location } from '../schemas.ts';

const params = z.object({ id: z.uuid() });
const offerParams = z.object({ id: z.uuid(), offerId: z.uuid() });

function assertSelf(riderId: string, actor: Actor) {
  if (actor.role !== 'admin' && actor.id !== riderId) throw new AppError(403, 'FORBIDDEN', 'This is another rider');
}

export const riderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/api/riders/:id/location', {
    onRequest: requireRole('rider'),
    config: { limit: 'location' },
    schema: {
      tags: ['riders'], summary: 'Send the rider\'s position (every 5 seconds)', security: bearer, params, body: location,
      description: 'A rider who sends nothing for 60 seconds goes offline and gets no offers until the next ping.',
      response: { 200: z.object({ online: z.literal(true) }), ...errors(400, 401, 403, 429) },
    },
  }, async (req) => {
    assertSelf(req.params.id, req.user);
    // The signed token already proves who the rider is, so a ping never touches Postgres.
    await savePings([{ riderId: req.params.id, lat: req.body.lat, lng: req.body.lng }]);
    return { online: true as const };
  });

  app.get('/api/riders/:id/location', {
    onRequest: requireRole('rider', 'admin'),
    schema: {
      tags: ['riders'], summary: 'Is the rider online, and where?', security: bearer, params,
      response: {
        200: z.object({ online: z.boolean(), location: location.nullable(), last_seen_at: z.string().nullable() }),
        ...errors(400, 401, 403, 429),
      },
    },
  }, async (req) => {
    assertSelf(req.params.id, req.user);
    const found = await getRiderLocation(req.params.id);
    if (!found) return { online: false, location: null, last_seen_at: null };
    return { online: true, location: { lat: found.lat, lng: found.lng }, last_seen_at: new Date(found.at).toISOString() };
  });

  app.get('/api/riders/:id/offers', {
    onRequest: requireRole('rider', 'admin'),
    schema: {
      tags: ['riders'], summary: 'Orders waiting for this rider\'s answer', security: bearer, params,
      response: {
        200: z.object({ offers: z.array(z.object({ offer_id: z.uuid(), order_id: z.uuid() })) }), ...errors(400, 401, 403, 429),
      },
    },
  }, async (req) => {
    assertSelf(req.params.id, req.user);
    return { offers: await openOffers(req.params.id) };
  });

  app.get('/api/riders/:id/batches', {
    onRequest: requireRole('rider', 'admin'),
    schema: {
      tags: ['riders'], summary: 'Two orders on one route, waiting for this rider\'s answer', security: bearer, params,
      description: 'The same offers are also in /offers and can be answered one by one. Orders are listed in delivery order. '
        + 'An order that is already ACCEPTED is one the rider has, and the PENDING one would travel with it.',
      response: {
        200: z.object({ batches: z.array(z.object({
          batch_id: z.uuid(), expires_at: z.string(),
          orders: z.array(z.object({ offer_id: z.uuid(), order_id: z.uuid(), status: z.enum(['PENDING', 'ACCEPTED']) })),
        })) }), ...errors(400, 401, 403, 429),
      },
    },
  }, async (req) => {
    assertSelf(req.params.id, req.user);
    return { batches: await openBatches(req.params.id) };
  });

  app.post('/api/riders/:id/batches/:batchId/accept', {
    onRequest: requireRole('rider'),
    schema: {
      tags: ['riders'], summary: 'Take both orders, or neither', security: bearer, params: z.object({ id: z.uuid(), batchId: z.uuid() }),
      response: {
        200: z.object({ batch_id: z.uuid(), status: z.literal('ACCEPTED'), orders: z.array(z.object({ offer_id: z.uuid(), order_id: z.uuid() })) }),
        ...errors(400, 401, 403, 404, 409, 429),
      },
    },
  }, async (req) => {
    assertSelf(req.params.id, req.user);
    return acceptBatch(req.params.id, req.params.batchId);
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    onRequest: requireRole('rider'),
    schema: {
      tags: ['riders'], summary: 'Take the order', security: bearer, params: offerParams,
      description: 'Works for 30 seconds after the offer was made; later it returns 409 OFFER_EXPIRED. '
        + 'Repeating a successful accept returns the same result.',
      response: { 200: z.object({ offer_id: z.uuid(), order_id: z.uuid(), status: z.literal('ACCEPTED') }), ...errors(400, 401, 403, 404, 409, 429) },
    },
  }, async (req) => {
    assertSelf(req.params.id, req.user);
    return acceptOffer(req.params.id, req.params.offerId);
  });

  app.post('/api/riders/:id/offers/:offerId/reject', {
    onRequest: requireRole('rider'),
    schema: {
      tags: ['riders'], summary: 'Refuse the order', security: bearer, params: offerParams,
      description: 'The next rider is asked right away. This rider is not asked about the same order again for 60 seconds.',
      response: { 200: z.object({ offer_id: z.uuid(), order_id: z.uuid(), status: z.literal('REJECTED') }), ...errors(400, 401, 403, 404, 409, 429) },
    },
  }, async (req) => {
    assertSelf(req.params.id, req.user);
    const result = await rejectOffer(req.params.id, req.params.offerId);
    await requestDispatch(result.order_id);
    return result;
  });
};
