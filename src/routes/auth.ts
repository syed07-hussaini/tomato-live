import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { hashPassword, signToken, verifyPassword, type Role } from '../auth.ts';
import { pool, withTransaction } from '../db.ts';
import { AppError } from '../errors.ts';
import { limitLogin } from '../rate-limit.ts';
import { errors, location, text } from '../schemas.ts';

const DEFAULT_CAPACITY = 2;
const role = z.enum(['customer', 'restaurant', 'rider']); // admin is missing on purpose
const email = z.email().max(254).toLowerCase();
const session = z.object({ id: z.uuid(), role: z.enum(['customer', 'restaurant', 'rider', 'admin']), token: z.string() });

// Checked when the email is unknown, so both failures take the same time and do not reveal who has an account.
const dummyHash = await hashPassword('no such user');

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/api/auth/register', {
    schema: {
      tags: ['auth'], summary: 'Create an account',
      body: z.object({
        email, password: z.string().min(8).max(128), name: text(100), role,
        location: location.optional().describe('Required for restaurants. For customers: the default delivery address.'),
      }).refine((b) => b.role !== 'restaurant' || b.location, { path: ['location'], message: 'Restaurants need a location' }),
      response: { 201: session, ...errors(400, 409) },
    },
  }, async (req, reply) => {
    const b = req.body;
    const hash = await hashPassword(b.password);
    const id = await withTransaction(async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [b.role, b.name, b.email, hash, b.location?.lat, b.location?.lng]);
      if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
      if (b.role === 'rider') {
        await tx.query('INSERT INTO riders (user_id, capacity) VALUES ($1, $2)', [rows[0].id, DEFAULT_CAPACITY]);
      }
      return rows[0].id;
    });
    return reply.code(201).send({ id, role: b.role, token: signToken(app, { id, role: b.role }) });
  });

  app.post('/api/auth/login', {
    schema: {
      tags: ['auth'], summary: 'Get a token',
      body: z.object({ email, password: z.string().max(128) }),
      response: { 200: session, ...errors(400, 401, 429) },
    },
  }, async (req, reply) => {
    // Railway puts the visitor's address in X-Real-IP; req.ip would be Railway's own proxy.
    const attempt = await limitLogin(reply, req.body.email, String(req.headers['x-real-ip'] ?? req.ip));
    const { rows } = await pool.query<{ id: string; role: Role; password_hash: string }>(
      'SELECT id, role, password_hash FROM users WHERE email = $1', [req.body.email]);
    const user = rows[0];
    const ok = await verifyPassword(req.body.password, user?.password_hash ?? dummyHash);
    if (!user || !ok) throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
    await attempt.giveBack();
    return { id: user.id, role: user.role, token: signToken(app, user) };
  });
};
