import { z } from 'zod';

// Checked once at startup: a missing variable stops the process with a clear message
// instead of failing later in the middle of a request.
const minutes = (byDefault: number) => z.coerce.number().positive().max(1440).default(byDefault);

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  PORT: z.coerce.number().int().default(3000),
  JWT_SECRET: z.string().min(32, 'must be at least 32 characters; see .env.example'),
  // How far from the restaurant to look for a rider.
  DISPATCH_RADIUS_METERS: z.coerce.number().positive().max(100_000).default(5000),
  // Shared with the payment provider. Without it the webhook answers 503 and accepts nothing.
  PAYMENT_WEBHOOK_SECRET: z.string().min(16).optional(),
  // AI support. Without a key it answers by rules only.
  GEMINI_API_KEY: z.string().trim().optional().transform((v) => v || undefined),
  GEMINI_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30_000).default(8000),
  // When a step counts as late. These are our assumptions; the brief gives no numbers.
  DELAY_PAYMENT_MINUTES: minutes(5),
  DELAY_ACCEPT_MINUTES: minutes(5),
  DELAY_KITCHEN_MINUTES: minutes(20),
  DELAY_RIDER_SEARCH_MINUTES: minutes(3),
  DELAY_DECLINED_OFFERS: z.coerce.number().int().min(1).default(2),
  DELAY_PICKUP_MINUTES: minutes(10),
  DELAY_ROAD_MINUTES: minutes(10),
  DELAY_TOTAL_MINUTES: minutes(45),
  // Test hooks hand out tokens to anyone who asks, so they stay off unless switched on.
  EVAL_HOOKS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // Optional: creates the first admin at startup. Nobody can register as admin.
  ADMIN_EMAIL: z.email().toLowerCase().optional(),
  ADMIN_PASSWORD: z.string().min(12).optional(),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment:\n' + z.prettifyError(parsed.error));
  process.exit(1);
}

export const config = parsed.data;
