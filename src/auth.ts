import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.ts';
import { pool } from './db.ts';
import { AppError } from './errors.ts';
import { limit } from './rate-limit.ts';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type Actor = { id: string; role: Role };

declare module '@fastify/jwt' {
  interface FastifyJWT { payload: Actor; user: Actor }
}

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;

/** Stored as salt:hash. scrypt is slow on purpose, which makes guessing stolen hashes expensive. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scryptAsync(password, salt, 32)).toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt = '', hash = ''] = stored.split(':');
  const actual = await scryptAsync(password, Buffer.from(salt, 'hex'), 32);
  return timingSafeEqual(actual, Buffer.from(hash, 'hex'));
}

export const signToken = (app: FastifyInstance, actor: Actor) => app.jwt.sign({ id: actor.id, role: actor.role });

/** Route guard: 401 without a valid token, 403 with the wrong role, 429 for too many requests. No roles listed = any
 *  logged-in user. Each request is charged here, once, to the route's own bucket or else the general one. */
export function requireRole(...roles: Role[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      await req.jwtVerify();
    } catch {
      throw new AppError(401, 'UNAUTHORIZED', 'A valid Bearer token is required');
    }
    if (roles.length && !roles.includes(req.user.role)) {
      throw new AppError(403, 'FORBIDDEN', `This needs one of these roles: ${roles.join(', ')}`);
    }
    await limit(reply, req.routeOptions.config.limit ?? 'general', req.user.id);
  };
}

export async function seedAdmin() {
  if (!config.ADMIN_EMAIL || !config.ADMIN_PASSWORD) return;
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
     ON CONFLICT (email) DO NOTHING`,
    [config.ADMIN_EMAIL, await hashPassword(config.ADMIN_PASSWORD)],
  );
}
