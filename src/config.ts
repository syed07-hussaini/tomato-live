import { z } from 'zod';

// Checked once at startup: a missing variable stops the process with a clear message
// instead of failing later in the middle of a request.
const schema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  PORT: z.coerce.number().int().default(3000),
  JWT_SECRET: z.string().min(32, 'must be at least 32 characters; see .env.example'),
  // How far from the restaurant to look for a rider.
  DISPATCH_RADIUS_METERS: z.coerce.number().positive().max(100_000).default(5000),
  // Shared with the payment provider. Without it the webhook answers 503 and accepts nothing.
  PAYMENT_WEBHOOK_SECRET: z.string().min(16).optional(),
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
