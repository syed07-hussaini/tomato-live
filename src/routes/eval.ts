import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { signToken, type Role } from '../auth.ts';
import { withTransaction } from '../db.ts';
import { errors, location, type Location } from '../schemas.ts';

const count = z.number().int().min(0).max(1000).default(0);
const actor = z.object({ id: z.uuid(), token: z.string() });

/** A random point within about 1.5 km. One degree of latitude is about 111 km. */
function scatter({ lat, lng }: Location): Location {
  const distance = (1.5 / 111) * Math.sqrt(Math.random());
  const angle = Math.random() * 2 * Math.PI;
  const clamp = (v: number, max: number) => Math.min(max, Math.max(-max, v));
  return { lat: clamp(lat + distance * Math.sin(angle), 90), lng: clamp(lng + distance * Math.cos(angle), 180) };
}

/** Registered only when EVAL_HOOKS=true. */
export const evalRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/api/eval/actors', {
    schema: {
      tags: ['eval'], summary: 'Create test riders, restaurants and customers with tokens',
      body: z.object({
        riders: count, restaurants: count, customers: count, near: location,
        rider_capacity: z.number().int().min(1).max(20).default(2),
      }),
      response: {
        200: z.object({
          riders: z.array(actor.extend({ capacity: z.number() })),
          restaurants: z.array(actor), customers: z.array(actor),
        }),
        ...errors(400),
      },
    },
  }, async (req) => {
    const { near, rider_capacity: capacity } = req.body;
    return withTransaction(async (tx) => {
      const create = async (role: Role, n: number) => {
        const points = Array.from({ length: n }, () => scatter(near));
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO users (role, name, lat, lng)
           SELECT $1, 'Test ' || $1, * FROM unnest($2::float8[], $3::float8[]) RETURNING id`,
          [role, points.map((p) => p.lat), points.map((p) => p.lng)]);
        return rows.map(({ id }) => ({ id, token: signToken(app, { id, role }) }));
      };
      const riders = await create('rider', req.body.riders);
      await tx.query('INSERT INTO riders (user_id, capacity) SELECT unnest($1::uuid[]), $2', [riders.map((r) => r.id), capacity]);
      return {
        riders: riders.map((r) => ({ ...r, capacity })),
        restaurants: await create('restaurant', req.body.restaurants),
        customers: await create('customer', req.body.customers),
      };
    });
  });
};
