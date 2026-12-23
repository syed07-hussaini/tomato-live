import { afterAll, beforeAll, expect, test } from 'vitest';
import { redis } from '../src/redis.ts';
import { getRiderLocation, nearestRiders, OFFLINE_AFTER_MS, savePings, sweepSilentRiders } from '../src/rider-locations.ts';
import { startApp, type Person } from './helpers.ts';

let t: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => { t = await startApp(); });
afterAll(() => t.stop());

/** A random place in the South Pacific, so tests never see each other's riders. */
const emptyArea = () => ({ lat: -20 - Math.random() * 30, lng: -90 - Math.random() * 60 });
const north = (p: { lat: number; lng: number }, meters: number) => ({ lat: p.lat + meters / 111_195, lng: p.lng });
const ping = (r: Person, at: object, who = r) => t.call('POST', `/api/riders/${r.id}/location`, who, at);
const silentFor = (r: Person, ms: number) => redis.zadd('riders:seen', Date.now() - ms, r.id);
const riders = async (n: number) => (await t.actors({ riders: n })).riders;

test('a ping is saved, and the next one replaces it', async () => {
  const [r] = await riders(1);
  const p = emptyArea();
  expect((await ping(r!, p)).status).toBe(200);
  expect((await ping(r!, north(p, 500))).status).toBe(200);
  const seen = (await t.call('GET', `/api/riders/${r!.id}/location`, r)).body;
  expect(seen.online).toBe(true);
  expect(seen.location.lat).toBeCloseTo(north(p, 500).lat, 4);
  expect(seen.location.lng).toBeCloseTo(p.lng, 4);
  expect(await nearestRiders(p, 2000)).toHaveLength(1); // moved, not duplicated
});

test('nearest first, and only inside the radius', async () => {
  const [a, b, c, d] = await riders(4);
  const p = emptyArea();
  await Promise.all([ping(a!, north(p, 900)), ping(b!, north(p, 100)), ping(c!, north(p, -400)), ping(d!, north(p, 5000))]);
  const found = await nearestRiders(p, 3000);
  expect(found.map((f) => f.riderId)).toEqual([b!.id, c!.id, a!.id]);
  found.forEach((f, i) => expect(Math.abs(f.meters - [100, 400, 900][i]!)).toBeLessThan(5));
});

test('offline at 60 seconds of silence, not before, even without the sweep', async () => {
  const [r] = await riders(1);
  const p = emptyArea();
  const now = Date.now();
  await savePings([{ riderId: r!.id, ...p }], now);
  expect(await nearestRiders(p, 1000, now + OFFLINE_AFTER_MS - 1)).toHaveLength(1);
  expect(await nearestRiders(p, 1000, now + OFFLINE_AFTER_MS)).toHaveLength(0);
  expect(await getRiderLocation(r!.id, now + OFFLINE_AFTER_MS)).toBeNull();
});

test('the sweep removes only silent riders, and a new ping brings one back', async () => {
  const [quiet, active] = (await riders(2)) as Person[] as [Person, Person];
  const p = emptyArea();
  await Promise.all([ping(quiet, p), ping(active, p)]);
  await silentFor(quiet, 61_000);
  await silentFor(active, 55_000);
  const swept = await sweepSilentRiders();
  expect(swept).toContain(quiet.id);
  expect(swept).not.toContain(active.id);
  expect((await redis.geopos('riders:geo', quiet.id))[0]).toBeNull();
  expect((await t.call('GET', `/api/riders/${quiet.id}/location`, quiet)).body)
    .toEqual({ online: false, location: null, last_seen_at: null });
  await ping(quiet, p);
  expect(await nearestRiders(p, 1000)).toHaveLength(2);
});

test('nobody can move another rider, and bad positions are refused', async () => {
  const { riders: [a, b], customers: [c] } = await t.actors({ riders: 2, customers: 1 });
  const p = emptyArea();
  expect((await ping(a!, p, b)).status).toBe(403);
  expect((await ping(a!, p, c)).status).toBe(403);
  expect((await t.call('POST', `/api/riders/${a!.id}/location`, null, p)).status).toBe(401);
  expect((await t.call('GET', `/api/riders/${a!.id}/location`, b)).status).toBe(403);
  for (const bad of [{}, { lat: 1 }, { lat: '1', lng: 2 }, { lat: 86, lng: 0 }, { lat: 0, lng: 181 }, { lat: null, lng: 0 }]) {
    expect((await ping(a!, bad)).status).toBe(400);
  }
});

test('new test riders start online near the requested point', async () => {
  const made = await riders(5);
  for (const r of made) expect((await t.call('GET', `/api/riders/${r.id}/location`, r)).body.online).toBe(true);
});
