import { riderChannel } from './announce.ts';
import { redis } from './redis.ts';
import type { Location } from './schemas.ts';

// Two Redis keys, each with one entry per rider that every ping overwrites:
//   riders:geo   where the rider is (a geo index, so "who is nearest?" is fast)
//   riders:seen  when the rider last pinged, in ms
const GEO = 'riders:geo';
const SEEN = 'riders:seen';

export const OFFLINE_AFTER_MS = 60_000;

/** A position and the Redis time, in ms, at which it was saved. */
export type RiderPosition = Location & { at: number };

// Save and announce as one step inside Redis. The time comes from Redis too, so all API processes share one clock
// and announcements go out in exactly the order the positions were saved.
const SAVE = `
  local now = ARGV[1]
  if now == '' then
    local t = redis.call('TIME')
    now = string.format('%.0f', t[1] * 1000 + math.floor(t[2] / 1000))
  end
  for i = 2, #ARGV, 3 do
    local id, lat, lng = ARGV[i], ARGV[i + 1], ARGV[i + 2]
    redis.call('GEOADD', KEYS[1], lng, lat, id) -- Redis wants longitude first
    redis.call('ZADD', KEYS[2], now, id)
    redis.call('PUBLISH', '${riderChannel('')}' .. id, '{"lat":' .. lat .. ',"lng":' .. lng .. ',"at":' .. now .. '}')
  end`;

/** Saves a batch of positions in one round trip. Tests pass `now` to make a position look old. */
export async function savePings(pings: ({ riderId: string } & Location)[], now?: number) {
  if (!pings.length) return;
  await redis.eval(SAVE, 2, GEO, SEEN, now ?? '', ...pings.flatMap((p) => [p.riderId, p.lat, p.lng]));
}

const isOnline = (seen: string | null | undefined, now: number) => seen != null && now - Number(seen) < OFFLINE_AFTER_MS;

/** The rider's position, or null when offline. */
export async function getRiderLocation(riderId: string, now = Date.now()): Promise<RiderPosition | null> {
  const [seen, [position]] = await Promise.all([redis.zscore(SEEN, riderId), redis.geopos(GEO, riderId)]);
  if (!isOnline(seen, now) || !position) return null;
  return { lng: Number(position[0]), lat: Number(position[1]), at: Number(seen) };
}

/** Which of these riders have pinged in the last 60 seconds. */
export async function onlineRiders(riderIds: string[], now = Date.now()): Promise<Set<string>> {
  if (!riderIds.length) return new Set();
  const seen = await redis.zmscore(SEEN, ...riderIds);
  return new Set(riderIds.filter((_, i) => isOnline(seen[i], now)));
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
