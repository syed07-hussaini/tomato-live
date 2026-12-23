import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { signToken, type Role } from '../auth.ts';
import { withTransaction } from '../db.ts';
import { savePings } from '../rider-locations.ts';
import { errors, location, type Location } from '../schemas.ts';

const count = z.number().int().min(0).max(1000).default(0);
const actor = z.object({ id: z.uuid(), token: z.string() });

/** A random point within about 1.5 km. One degree of latitude is about 111 km. */
function scatter({ lat, lng }: Location): Location {
  const distance = (1.5 / 111) * Math.sqrt(Math.random());
  const angle = Math.random() * 2 * Math.PI;
  const clamp = (v: number, max: number) => Math.min(max, Math.max(-max, v));
  return { lat: clamp(lat + distance * Math.sin(angle), 85), lng: clamp(lng + distance * Math.cos(angle), 180) };
}

/** Registered only when EVAL_HOOKS=true. */
export const evalRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/api/eval/actors', {
    schema: {
      tags: ['eval'], summary: 'Create test riders, restaurants and customers with tokens',
      description: 'Everyone is placed within about 1.5 km of "near". Riders start online there, as if they had just pinged.',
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
    const riderPoints = Array.from({ length: req.body.riders }, () => scatter(near));
    const made = await withTransaction(async (tx) => {
      const create = async (role: Role, points: Location[]) => {
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO users (role, name, lat, lng)
           SELECT $1, 'Test ' || $1, * FROM unnest($2::float8[], $3::float8[]) RETURNING id`,
          [role, points.map((p) => p.lat), points.map((p) => p.lng)]);
        return rows.map(({ id }) => ({ id, token: signToken(app, { id, role }) }));
      };
      const riders = await create('rider', riderPoints);
      await tx.query('INSERT INTO riders (user_id, capacity) SELECT unnest($1::uuid[]), $2', [riders.map((r) => r.id), capacity]);
      return {
        riders: riders.map((r) => ({ ...r, capacity })),
        restaurants: await create('restaurant', Array.from({ length: req.body.restaurants }, () => scatter(near))),
        customers: await create('customer', Array.from({ length: req.body.customers }, () => scatter(near))),
      };
    });
    // Which rider gets which point does not matter: all points are random.
    await savePings(made.riders.map((r, i) => ({ riderId: r.id, ...riderPoints[i]! })));
    return made;
  });
};
