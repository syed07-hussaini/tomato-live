import { createHash } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import { config } from './config.ts';
import { AppError } from './errors.ts';
import { redis } from './redis.ts';

// Token bucket: a full bucket allows a burst, and it refills at a steady rate. All API processes share the buckets in Redis.
const LIMITS = {
  general: { burst: config.RATE_GENERAL_BURST, perMinute: config.RATE_GENERAL_PER_MINUTE },
  orders: { burst: config.RATE_ORDERS_BURST, perMinute: config.RATE_ORDERS_PER_MINUTE },
  location: { burst: config.RATE_LOCATION_BURST, perMinute: config.RATE_LOCATION_PER_MINUTE },
  support: { burst: config.RATE_SUPPORT_BURST, perMinute: config.RATE_SUPPORT_PER_MINUTE },
  login: { burst: config.RATE_LOGIN_BURST, perMinute: config.RATE_LOGIN_PER_MINUTE },
};
export type LimitName = keyof typeof LIMITS;

declare module 'fastify' {
  /** Which bucket a logged-in route uses. Without one it is `general`. It is never both. */
  interface FastifyContextConfig { limit?: LimitName }
}

// Refill, check and take happen inside Redis as one step, so requests at the same moment cannot take the same token.
// Returns 0 when allowed, else the milliseconds until there is a token. The clock is Redis's own, the same for every process.
// A cost of -1 gives a token back.
const TAKE = `
local burst, per_ms, cost = tonumber(ARGV[1]), tonumber(ARGV[2]) / 60000, tonumber(ARGV[3])
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local saved = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = burst
if saved[1] then tokens = math.min(burst, tonumber(saved[1]) + math.max(0, now - tonumber(saved[2])) * per_ms) end
local wait = 0
if tokens >= cost then tokens = math.min(burst, tokens - cost) else wait = math.ceil((cost - tokens) / per_ms) end
redis.call('HSET', KEYS[1], 'tokens', string.format('%.9f', tokens), 'at', string.format('%.0f', now))
redis.call('PEXPIRE', KEYS[1], math.ceil(burst / per_ms))
return wait`; // once a bucket would be full again, its key can go: a missing bucket counts as full

const GIVE_UP_MS = 250;
let working = true;

/** Milliseconds to wait, or 0. If Redis fails or is slow the answer is 0: the limiter must never be what stops the service. */
async function take(name: LimitName, who: string, cost: 1 | -1): Promise<number> {
  const { burst, perMinute } = LIMITS[name];
  let timer: NodeJS.Timeout | undefined;
  const tooSlow = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Redis is too slow')), GIVE_UP_MS); });
  try {
    const wait = await Promise.race([redis.eval(TAKE, 1, `rate:${name}:${who}`, burst, perMinute, cost) as Promise<number>, tooSlow]);
    if (!working) console.log('Rate limits work again');
    working = true;
    return wait;
  } catch (err) {
    if (working) console.error('Rate limits are off, requests are allowed:', (err as Error).message);
    working = false;
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

/** Takes one token, or answers 429 with Retry-After. */
export async function limit(reply: FastifyReply, name: LimitName, who: string) {
  const wait = await take(name, who, 1);
  if (!wait) return;
  const seconds = Math.ceil(wait / 1000);
  reply.header('retry-after', seconds);
  throw new AppError(429, 'RATE_LIMITED', `Too many requests. Try again in ${seconds} s`, { retry_after_seconds: seconds });
}

/** Only failed logins should count, but counting after the password check would let 100 guesses at once slip through.
 *  So every attempt takes a token first, and a correct password gives it back. */
export async function limitLogin(reply: FastifyReply, email: string, ip: string) {
  // Both together: a stranger elsewhere cannot lock you out. Hashed, so Redis holds no email addresses.
  const who = createHash('sha256').update(`${email}|${ip}`).digest('hex');
  await limit(reply, 'login', who);
  return { giveBack: () => take('login', who, -1) };
}
