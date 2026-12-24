import type { FastifyReply } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireRole } from '../auth.ts';
import { AppError } from '../errors.ts';
import { STATUSES } from '../order-state.ts';
import { getOrder } from '../orders.ts';
import { bearer, errors, location } from '../schemas.ts';
import { createTracker, isFinished } from '../tracking.ts';

const HEARTBEAT_MS = 15_000;
const MAX_STREAMS_PER_USER = 50; // on one API process
const MAX_UNSENT_BYTES = 64 * 1024;

const message = z.object({
  type: z.enum(['snapshot', 'status', 'location']),
  order_id: z.uuid(), status: z.enum(STATUSES), rider_id: z.uuid().nullable(),
  rider_location: location.extend({ updated_at: z.string(), stale: z.boolean() }).nullable(),
  eta_seconds: z.number().nullable(), eta_at: z.string().nullable(), sent_at: z.string(),
});

/** Writes Server-Sent Events. The 200 and its headers go out with the first event, so earlier errors stay normal JSON. */
function eventStream(reply: FastifyReply) {
  const res = reply.raw;
  const write = (chunk: string) => {
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      reply.hijack(); // from here on we write to the socket ourselves
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no', // asks proxies not to hold messages back
      });
      // How long a browser waits before reconnecting. Random, so clients cut off together do not return together.
      res.write(`retry: ${1000 + Math.floor(Math.random() * 2000)}\n\n`);
    }
    res.write(chunk);
    // A client that stops reading would fill our memory. Cut it off: it reconnects and gets a fresh snapshot.
    if (res.writableLength > MAX_UNSENT_BYTES) res.destroy();
  };
  return {
    // No "event:" line, so a browser's plain onmessage receives everything.
    send: (data: object, id?: string) => write(`${id ? `id: ${id}\n` : ''}data: ${JSON.stringify(data)}\n\n`),
    heartbeat: () => { if (res.headersSent) write(': keep-alive\n\n'); },
    end: () => { if (!res.writableEnded) res.end(); },
  };
}

export const trackingRoutes: FastifyPluginAsyncZod = async (app) => {
  const tracker = createTracker();
  const streamsOf = new Map<string, number>();
  app.addHook('preClose', async () => tracker.stop());

  app.get('/api/orders/:id/track', {
    onRequest: requireRole(),
    schema: {
      tags: ['orders'], summary: 'Follow an order live (Server-Sent Events)', security: bearer,
      produces: ['text/event-stream'],
      params: z.object({ id: z.uuid() }),
      headers: z.looseObject({ 'last-event-id': z.string().max(100).optional() }),
      description: 'Each event\'s `data` is the full current state as JSON: first a `snapshot`, then `status` and `location` '
        + 'changes. The stream ends after DELIVERED or CANCELLED, or when the token expires. A `: keep-alive` comment comes '
        + 'every 15 seconds. After any disconnect, connect again: the first event is always a fresh snapshot. '
        + '`rider_location` and `eta_seconds` are null until a rider accepts and when the rider has been silent for 60 seconds; '
        + '`stale` means no ping for 20 seconds. The ETA assumes 20 km/h over 1.3 times the straight-line distance, with no traffic data.',
      response: {
        200: message.describe('A stream of `data:` lines, each holding this JSON'),
        204: z.null().describe('The order is finished and Last-Event-ID shows you already have its final state'),
        ...errors(400, 401, 403, 404, 429),
      },
    },
  }, async (req, reply) => {
    const userId = req.user.id;
    const order = await getOrder(req.params.id, req.user); // 404 or 403 before any stream exists

    const open = streamsOf.get(userId) ?? 0;
    if (open >= MAX_STREAMS_PER_USER) throw new AppError(429, 'TOO_MANY_STREAMS', 'Close another tracking stream first');
    streamsOf.set(userId, open + 1);

    const stream = eventStream(reply);
    let closed = false;
    let leave = () => {};
    let expiry: NodeJS.Timeout | undefined;
    const heartbeat = setInterval(stream.heartbeat, HEARTBEAT_MS);
    const cleanUp = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(expiry);
      leave();
      const left = streamsOf.get(userId)! - 1;
      if (left) streamsOf.set(userId, left); else streamsOf.delete(userId);
    };
    reply.raw.on('close', cleanUp); // the client left, the network failed, or we ended it

    try {
      let alreadyKnown = false;
      const stop = await tracker.join(order.id, {
        send: (data, id) => {
          // Last-Event-ID never skips the checks or the snapshot. It only tells a client that has the ending to stop.
          alreadyKnown = data.type === 'snapshot' && isFinished(data.status) && req.headers['last-event-id'] === id;
          if (!alreadyKnown) stream.send(data, id);
        },
        end: () => { if (!alreadyKnown) stream.end(); },
      });
      if (closed) { stop(); return reply; } // the client left while we were connecting
      leave = stop;
      if (alreadyKnown) return reply.code(204).send(null);
      const { exp } = req.user as { exp?: number };
      if (exp) expiry = setTimeout(stream.end, Math.min(Math.max(0, exp * 1000 - Date.now()), 2 ** 31 - 1));
      return reply;
    } catch (err) {
      cleanUp();
      throw err;
    }
  });
};
