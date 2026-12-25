import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireRole } from '../auth.ts';
import { DELAY_CATEGORIES, delayReport } from '../delays.ts';
import { AppError } from '../errors.ts';
import type { Gemini } from '../gemini.ts';
import { STATUSES } from '../order-state.ts';
import { getOrder } from '../orders.ts';
import { bearer, errors, text } from '../schemas.ts';
import { surgeReport } from '../surge.ts';
import { answerQuestion, defaultOrder, FALLBACKS, orderIdIn, TOOL_NAMES } from '../support.ts';

const category = z.enum(DELAY_CATEGORIES);

export const supportRoutes: FastifyPluginAsyncZod<{ gemini: Gemini | null }> = async (app, { gemini }) => {
  app.post('/api/support/ask', {
    onRequest: requireRole('customer'),
    config: { limit: 'support' },
    schema: {
      tags: ['support'], summary: 'Ask about your order: "where is my order?", "why is it late?"', security: bearer,
      description: 'Without `order_id` it answers about the order you asked about last, or your newest active one. '
        + 'Every fact is read from the database for each question. `source` says who understood the question: `ai`, or `rules` '
        + 'when Gemini was slow, unavailable or wrong (`fallback_reason`). The sentences and facts come from this server in both cases.',
      body: z.object({
        question: text(500).optional(), message: text(500).optional().describe('Another name for `question`'), order_id: z.uuid().optional(),
      }).refine((b) => b.question ?? b.message, { path: ['question'], message: 'Send a question' }),
      response: {
        200: z.object({
          answer: z.string(), order_id: z.uuid(), status: z.enum(STATUSES), eta_minutes: z.number().nullable(),
          rider_location: z.enum(['none', 'live', 'stale', 'unavailable']),
          delay: z.object({ late: z.boolean(), category, minutes: z.number() }),
          source: z.enum(['ai', 'rules']), tools_used: z.array(z.enum(TOOL_NAMES)), fallback_reason: z.enum(FALLBACKS).nullable(),
        }),
        ...errors(400, 401, 403, 404, 429),
      },
    },
  }, async (req) => {
    const question = (req.body.question ?? req.body.message)!;
    const orderId = req.body.order_id ?? orderIdIn(question) ?? await defaultOrder(req.user.id);
    if (!orderId) throw new AppError(404, 'ORDER_NOT_FOUND', 'You have no orders yet');
    await getOrder(orderId, req.user); // 403 or 404 here, before Gemini hears anything
    return answerQuestion(gemini, req.user.id, orderId, question);
  });

  app.get('/api/ops/surge', {
    onRequest: requireRole('admin'),
    schema: {
      tags: ['support'], summary: 'Where more orders wait than riders have free slots', security: bearer,
      description: 'One row per restaurant with waiting orders, longest wait first, at most 50. An area is everything within the dispatch '
        + 'radius of the restaurant. Free slots do not include slots reserved by open offers.',
      response: {
        200: z.object({
          waiting_orders: z.number().describe('READY, without a rider and without an open offer'),
          areas: z.array(z.object({
            restaurant_id: z.uuid(), waiting_here: z.number(), longest_wait_seconds: z.number(),
            waiting_in_area: z.number(), free_slots_in_area: z.number(), shortage: z.boolean(),
          })),
        }),
        ...errors(401, 403, 429),
      },
    },
  }, async () => surgeReport());

  app.get('/api/ops/delays', {
    onRequest: requireRole('admin', 'restaurant'),
    schema: {
      tags: ['support'], summary: 'Why orders are late, and which need attention', security: bearer,
      description: 'Admins see every order, a restaurant only its own. Categories come from timestamps, not from AI. The limits that '
        + 'make a step "late" are configurable assumptions. Looks at the newest 5000 orders at most.',
      querystring: z.object({ hours: z.coerce.number().int().min(1).max(168).default(24) }),
      response: {
        200: z.object({
          hours: z.number(), orders_checked: z.number(), orders_late: z.number(), average_delay_minutes: z.number(),
          categories: z.array(z.object({ category, count: z.number(), average_delay_minutes: z.number() })),
          needs_attention_count: z.number(),
          needs_attention: z.array(z.object({
            order_id: z.uuid(), restaurant_id: z.uuid(), status: z.enum(STATUSES), category,
            delay_minutes: z.number(), rider_offline: z.boolean(), placed_at: z.string(),
          })).describe('Late or with an unreachable rider, and not delivered yet. Longest delay first, at most 50.'),
        }),
        ...errors(400, 401, 403, 429),
      },
    },
  }, async (req) => delayReport(req.query.hours, req.user.role === 'admin' ? null : req.user.id));
};
