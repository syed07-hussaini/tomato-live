import { redis } from './redis.ts';
import type { Location } from './schemas.ts';

// Two Redis keys, each with one entry per rider that every ping overwrites:
//   riders:geo   where the rider is (a geo index, so "who is nearest?" is fast)
//   riders:seen  when the rider last pinged, in ms
const GEO = 'riders:geo';
const SEEN = 'riders:seen';

export const OFFLINE_AFTER_MS = 60_000;

/** Saves a batch of positions in one round trip. MULTI makes both keys change together. */
export async function savePings(pings: ({ riderId: string } & Location)[], now = Date.now()) {
  if (!pings.length) return;
  const tx = redis.multi();
  for (const { riderId, lat, lng } of pings) {
    tx.geoadd(GEO, lng, lat, riderId); // Redis wants longitude first
    tx.zadd(SEEN, now, riderId);
  }
  const results = await tx.exec();
  const failed = results?.find(([err]) => err);
  if (!results || failed) throw failed?.[0] ?? new Error('Redis did not save the location');
}

const isOnline = (seen: string | null | undefined, now: number) => seen != null && now - Number(seen) < OFFLINE_AFTER_MS;

/** The rider's position, or null when offline. */
export async function getRiderLocation(riderId: string, now = Date.now()): Promise<(Location & { seenAt: Date }) | null> {
  const [seen, [position]] = await Promise.all([redis.zscore(SEEN, riderId), redis.geopos(GEO, riderId)]);
  if (!isOnline(seen, now) || !position) return null;
  return { lng: Number(position[0]), lat: Number(position[1]), seenAt: new Date(Number(seen)) };
}

/** Online riders within the radius, nearest first. */
export async function nearestRiders(from: Location, radiusMeters: number, now = Date.now()) {
  const found = await redis.geosearch(GEO, 'FROMLONLAT', from.lng, from.lat, 'BYRADIUS', radiusMeters, 'm', 'ASC', 'WITHDIST') as [string, string][];
  if (!found.length) return [];
  // The time check happens here too, so a silent rider is skipped even if the sweep has not run yet.
  const seen = await redis.zmscore(SEEN, ...found.map(([id]) => id));
  return found.filter((_, i) => isOnline(seen[i], now)).map(([riderId, meters]) => ({ riderId, meters: Number(meters) }));
}

// Runs inside Redis as one step, so a ping can never arrive between "is silent" and "remove".
const SWEEP = `
  local silent = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 1000)
  if #silent > 0 then
    redis.call('ZREM', KEYS[1], unpack(silent))
    redis.call('ZREM', KEYS[2], unpack(silent))
  end
  return silent`;

/** Removes riders who have been silent for 60 seconds and returns their ids. The worker calls this every 5 s. */
export async function sweepSilentRiders(now = Date.now()) {
  return await redis.eval(SWEEP, 2, GEO, SEEN, now - OFFLINE_AFTER_MS) as string[];
}
