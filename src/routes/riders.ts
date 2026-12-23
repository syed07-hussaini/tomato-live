import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireRole, type Actor } from '../auth.ts';
import { AppError } from '../errors.ts';
import { getRiderLocation, savePings } from '../rider-locations.ts';
import { bearer, errors, location } from '../schemas.ts';

const params = z.object({ id: z.uuid() });

function assertSelf(riderId: string, actor: Actor) {
  if (actor.role !== 'admin' && actor.id !== riderId) throw new AppError(403, 'FORBIDDEN', 'This is another rider');
}

export const riderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/api/riders/:id/location', {
    onRequest: requireRole('rider'),
    schema: {
      tags: ['riders'], summary: 'Send the rider\'s position (every 5 seconds)', security: bearer, params, body: location,
      description: 'A rider who sends nothing for 60 seconds goes offline and gets no offers until the next ping.',
      response: { 200: z.object({ online: z.literal(true) }), ...errors(400, 401, 403) },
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
        ...errors(400, 401, 403),
      },
    },
  }, async (req) => {
    assertSelf(req.params.id, req.user);
    const found = await getRiderLocation(req.params.id);
    if (!found) return { online: false, location: null, last_seen_at: null };
    return { online: true, location: { lat: found.lat, lng: found.lng }, last_seen_at: found.seenAt.toISOString() };
  });
};
