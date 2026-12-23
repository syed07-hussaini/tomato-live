import { z } from 'zod';

// Redis geo indexes stop at about 85 degrees of latitude, far beyond any city.
export const location = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) });
export type Location = z.infer<typeof location>;

/** Short trimmed text. Postgres cannot store the null character, so it is refused here. */
export const text = (max: number) =>
  z.string().trim().min(1).max(max).refine((s) => !s.includes('\0'), 'Must not contain null characters');

export const errorBody = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
});

/** Adds the shared error body to a route's documented responses. */
export const errors = <S extends number>(...statuses: S[]) =>
  Object.fromEntries(statuses.map((s) => [s, errorBody])) as Record<S, typeof errorBody>;

export const bearer = [{ bearerAuth: [] }];
