import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { trackOrder, waitBefore } from '../scripts/track.ts';
import { orderChannel, riderChannel } from '../src/announce.ts';
import { buildApp } from '../src/app.ts';
import { signToken } from '../src/auth.ts';
import { pool } from '../src/db.ts';
import { etaSeconds } from '../src/eta.ts';
import { acceptOffer, dispatchOrder } from '../src/offers.ts';
import { redis } from '../src/redis.ts';
import { savePings } from '../src/rider-locations.ts';
import { createTracker, type TrackingMessage } from '../src/tracking.ts';
import { startApp, type Person } from './helpers.ts';

let t: Awaited<ReturnType<typeof startApp>>;
let other: Awaited<ReturnType<typeof buildApp>>; // a second API with its own tracker, as if on another server
let url: string;
let otherUrl: string;
const urlOf = (app: { server: { address(): unknown } }) => `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
beforeAll(async () => {
  t = await startApp();
  other = await buildApp({ logger: false });
  await Promise.all([t.app.listen({ port: 0 }), other.listen({ port: 0 })]);
  [url, otherUrl] = [urlOf(t.app), urlOf(other)];
});
const open = new Set<AbortController>();
afterEach(() => { vi.restoreAllMocks(); for (const c of open) c.abort(); open.clear(); });
afterAll(async () => { await other.close(); await t.stop(); });

type Trip = { id: string; customer: Person; restaurant: Person; rider: Person; shop: { lat: number; lng: number }; drop: { lat: number; lng: number } };
const move = (id: string, status: string, who: Person) => t.call('POST', `/api/orders/${id}/status`, who, { status });
/** A paid order with its own restaurant, alone in the Indian Ocean so other tests cannot take its rider. */
async function placed(): Promise<Omit<Trip, 'rider'>> {
  const near = { lat: -15 - Math.random() * 30, lng: 60 + Math.random() * 30 };
  const { customers: [customer], restaurants: [restaurant] } = await t.actors({ customers: 1, restaurants: 1, near });
  const { body } = await t.call('POST', '/api/orders', customer!, { restaurant_id: restaurant!.id, items: [{ name: 'Poha', price: 40 }] }, { 'idempotency-key': 'k' });
  await pool.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [body.id]);
  const { rows: [shop] } = await pool.query('SELECT lat, lng FROM users WHERE id = $1', [restaurant!.id]);
  return { id: body.id, customer: customer!, restaurant: restaurant!, shop, drop: body.drop };
}
async function assign(trip: Omit<Trip, 'rider'>): Promise<Trip> {
  await t.actors({ riders: 1, near: trip.shop });
  await dispatchOrder(trip.id);
  const { rows: [offer] } = await pool.query(`SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [trip.id]);
  await acceptOffer(offer.rider_id, offer.id);
  return { ...trip, rider: { id: offer.rider_id, token: signToken(t.app, { id: offer.rider_id, role: 'rider' }) } };
}
async function assigned(): Promise<Trip> {
  const trip = await placed();
  await move(trip.id, 'ACCEPTED', trip.restaurant);
  await move(trip.id, 'READY', trip.restaurant);
  return assign(trip);
}
const ping = (rider: Person, at: { lat: number; lng: number }) => t.call('POST', `/api/riders/${rider.id}/location`, rider, at);
const listeners = async (channel: string) => Number((await redis.pubsub('NUMSUB', channel) as [string, number])[1]);

/** Opens a real stream over the network and collects what arrives. */
async function watch(id: string, who: Person | null, base = url, headers: Record<string, string> = {}) {
  const control = new AbortController();
  open.add(control);
  const res = await fetch(`${base}/api/orders/${id}/track`, {
    headers: { ...(who && { authorization: `Bearer ${who.token}` }), ...headers }, signal: control.signal,
  });
  const messages: TrackingMessage[] = [];
  const ids: (string | undefined)[] = [];
  let raw = '';
  let ended = false;
  if (res.headers.get('content-type') === 'text/event-stream') {
    (async () => {
      let rest = '';
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
        raw += chunk;
        const events = (rest + chunk).split('\n\n');
        rest = events.pop()!;
        for (const e of events) {
          const data = /^data: (.*)$/m.exec(e)?.[1];
          if (data) { messages.push(JSON.parse(data)); ids.push(/^id: (.*)$/m.exec(e)?.[1]); }
        }
      }
    })().then(() => { ended = true; }, () => { ended = true; });
  }
  return {
    status: res.status, res, messages, ids, raw: () => raw, ended: () => ended, close: () => control.abort(),
    until: async (match: (m: TrackingMessage) => boolean, timeout = 4000) =>
      vi.waitFor(() => { const m = messages.find(match); if (!m) throw new Error(`not received; got ${JSON.stringify(messages.map((x) => [x.type, x.status]))}`); return m; }, { timeout, interval: 10 }),
  };
}

test('a customer gets a snapshot at once, then every status up to the end of the stream', async () => {
  const trip = await placed();
  const s = await watch(trip.id, trip.customer);
  expect(s.status).toBe(200);
  expect(await s.until((m) => m.type === 'snapshot')).toMatchObject({ order_id: trip.id, status: 'PLACED', rider_id: null, rider_location: null, eta_seconds: null });
  await move(trip.id, 'ACCEPTED', trip.restaurant);
  await s.until((m) => m.status === 'ACCEPTED');
  await move(trip.id, 'READY', trip.restaurant);
  const ready = await s.until((m) => m.status === 'READY');
  expect(ready.eta_seconds).toBeNull(); // no rider yet, so no guess
  const { rider } = await assign(trip);
  expect((await s.until((m) => m.rider_id === rider.id)).rider_location).not.toBeNull();
  await move(trip.id, 'PICKED_UP', rider);
  await s.until((m) => m.status === 'PICKED_UP');
  await move(trip.id, 'DELIVERED', rider);
  expect(await s.until((m) => m.status === 'DELIVERED')).toMatchObject({ rider_location: null, eta_seconds: null });
  await vi.waitFor(() => expect(s.ended()).toBe(true));
  expect(s.messages.filter((m) => m.type !== 'location').map((m) => m.status))
    .toEqual(['PLACED', 'ACCEPTED', 'READY', 'READY', 'PICKED_UP', 'DELIVERED']); // the second READY names the rider
});

test('status changes made in a burst are all reported, in order', async () => {
  const trip = await placed();
  const s = await watch(trip.id, trip.customer);
  // Both saved before anything is announced: the tracker reads them together.
  await pool.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1`, [trip.id]);
  await pool.query(`INSERT INTO order_events (order_id, from_status, to_status) VALUES ($1, 'PLACED', 'ACCEPTED')`, [trip.id]);
  await move(trip.id, 'READY', trip.restaurant);
  await s.until((m) => m.status === 'READY');
  expect(s.messages.map((m) => m.status)).toEqual(['PLACED', 'ACCEPTED', 'READY']);
  expect(s.ids[1]).toBeUndefined(); // a step on the way must not look like "I have everything"
});

test('a ping reaches the customer through another API process, and the ETA follows the rider', async () => {
  const trip = await assigned();
  const s = await watch(trip.id, trip.customer, otherUrl); // pings go to the first API, this stream is on the second
  const far = { lat: trip.shop.lat + 0.03, lng: trip.shop.lng };
  const close = { lat: trip.shop.lat + 0.005, lng: trip.shop.lng };
  await ping(trip.rider, far);
  const a = await s.until((m) => m.type === 'location' && Math.abs(m.rider_location!.lat - far.lat) < 1e-4);
  await ping(trip.rider, close);
  const b = await s.until((m) => m.type === 'location' && Math.abs(m.rider_location!.lat - close.lat) < 1e-4);
  expect(b.eta_seconds!).toBeLessThan(a.eta_seconds!);
  expect(b.rider_location!.stale).toBe(false);
  await move(trip.id, 'PICKED_UP', trip.rider);
  const picked = await s.until((m) => m.status === 'PICKED_UP');
  expect(picked.eta_seconds).toBe(etaSeconds(picked.rider_location!, trip.shop, trip.drop, true)); // now straight to the customer
});

test('the ETA is distance x 1.3 at 20 km/h, plus the pickup when it is still ahead', () => {
  const at = (km: number) => ({ lat: km / 111.195, lng: 0 });
  expect(etaSeconds(at(1), at(5), at(0), true)).toBe(234); // 1.3 km at 5.56 m/s
  expect(etaSeconds(at(2), at(1), at(0), false)).toBe(588); // 234 + 120 + 234
  expect(etaSeconds(at(0), at(5), at(0), true)).toBe(0);
});

test('only people on the order may connect', async () => {
  const [mine, theirs] = await Promise.all([assigned(), assigned()]);
  for (const who of [mine.customer, mine.restaurant, mine.rider, t.admin]) expect((await watch(mine.id, who)).status).toBe(200);
  for (const who of [theirs.customer, theirs.restaurant, theirs.rider]) {
    const refused = await watch(mine.id, who);
    expect(refused.status).toBe(403);
    expect((await refused.res.json() as any).error.code).toBe('FORBIDDEN');
  }
  expect((await watch(crypto.randomUUID(), mine.customer)).status).toBe(404);
  expect((await watch('not-an-id', mine.customer)).status).toBe(400);
});

test('missing, broken and expired tokens get 401; a stream closes when its token expires', async () => {
  const trip = await placed();
  const signed = (expiresIn: number) => // in seconds
     ({ id: trip.customer.id, token: t.app.jwt.sign({ id: trip.customer.id, role: 'customer' }, { expiresIn }) });
  const expired = signed(1);
  await new Promise((done) => setTimeout(done, 1100));
  const short = signed(2);
  expect((await watch(trip.id, null)).status).toBe(401);
  expect((await watch(trip.id, { id: '', token: `${trip.customer.token}x` })).status).toBe(401);
  expect((await watch(trip.id, expired)).status).toBe(401);
  const s = await watch(trip.id, short);
  expect(s.status).toBe(200);
  await vi.waitFor(() => expect(s.ended()).toBe(true), { timeout: 4000 });
  expect((await watch(trip.id, short)).status).toBe(401);
});

test('a silent rider becomes stale and then disappears, without any new ping', async () => {
  const [a, b] = await Promise.all([assigned(), assigned()]);
  await savePings([{ riderId: a.rider.id, ...a.shop }], Date.now() - 18_000);
  await savePings([{ riderId: b.rider.id, ...b.shop }], Date.now() - 57_000);
  const [sa, sb] = await Promise.all([watch(a.id, a.customer), watch(b.id, b.customer)]);
  expect((await sa.until((m) => m.type === 'snapshot')).rider_location!.stale).toBe(false);
  expect((await sb.until((m) => m.type === 'snapshot')).rider_location!.stale).toBe(true);
  const [stale, gone] = await Promise.all([
    sa.until((m) => m.rider_location?.stale === true, 9000), sb.until((m) => m.rider_location === null, 9000)]);
  expect(stale.eta_seconds).not.toBeNull();
  expect(gone).toMatchObject({ rider_location: null, eta_seconds: null, status: 'READY' });
  await ping(b.rider, b.shop);
  await sb.until((m) => m.rider_location?.stale === false); // back online
}, 15_000);

test('a finished order gives one last snapshot, without the rider, and Last-Event-ID stops the reconnecting', async () => {
  const [done, cancelled] = await Promise.all([assigned(), assigned()]);
  const live = await watch(cancelled.id, cancelled.customer);
  await move(cancelled.id, 'CANCELLED', t.admin);
  await live.until((m) => m.status === 'CANCELLED');
  await vi.waitFor(() => expect(live.ended()).toBe(true));
  await move(done.id, 'PICKED_UP', done.rider);
  await move(done.id, 'DELIVERED', done.rider);
  await ping(done.rider, done.shop); // still online, but no longer this customer's business
  const s = await watch(done.id, done.customer);
  await vi.waitFor(() => expect(s.ended()).toBe(true));
  expect(s.messages).toHaveLength(1);
  expect(s.messages[0]).toMatchObject({ type: 'snapshot', status: 'DELIVERED', rider_location: null, eta_seconds: null });
  const id = s.ids[0]!;
  expect((await watch(done.id, done.customer, url, { 'last-event-id': id })).status).toBe(204);
  expect((await watch(done.id, done.customer, url, { 'last-event-id': '1-0' })).status).toBe(200); // older: gets the ending
  expect((await watch(done.id, cancelled.customer, url, { 'last-event-id': id })).status).toBe(403); // never skips the check
});

test('when everybody leaves, nothing keeps listening', async () => {
  const trip = await assigned();
  const all = await Promise.all(Array.from({ length: 5 }, () => watch(trip.id, trip.customer)));
  expect(await listeners(orderChannel(trip.id))).toBe(1); // five people, one subscription
  expect(await listeners(riderChannel(trip.rider.id))).toBe(1);
  all.slice(1).forEach((s) => s.close());
  await ping(trip.rider, { lat: trip.shop.lat + 0.01, lng: trip.shop.lng });
  await all[0]!.until((m) => m.type === 'location'); // the one who stayed is not affected
  all[0]!.close();
  await vi.waitFor(async () => {
    expect(await listeners(orderChannel(trip.id))).toBe(0);
    expect(await listeners(riderChannel(trip.rider.id))).toBe(0);
  });
});

test('200 streams on two APIs: everyone gets their own order and nothing else', async () => {
  const trips = await Promise.all(Array.from({ length: 20 }, assigned));
  const streams = (await Promise.all(trips.map((trip) => Promise.all(Array.from({ length: 10 }, async (_, i) =>
    ({ trip, s: await watch(trip.id, trip.customer, i % 2 ? url : otherUrl) })))))).flat();
  expect(streams.every(({ s }) => s.status === 200)).toBe(true);
  await Promise.all(trips.map((trip) => ping(trip.rider, { lat: trip.shop.lat + 0.01, lng: trip.shop.lng })));
  await Promise.all(streams.map(({ s }) => s.until((m) => m.type === 'location')));
  for (const { trip, s } of streams) {
    expect(s.messages.every((m) => m.order_id === trip.id && m.rider_id === trip.rider.id)).toBe(true);
    expect(s.messages.every((m) => Math.abs(m.rider_location!.lat - trip.shop.lat) < 0.05)).toBe(true);
  }
}, 20_000);

test('one user can hold 50 streams, not 51, and gets the place back after closing one', async () => {
  const trip = await placed();
  const all = await Promise.all(Array.from({ length: 50 }, () => watch(trip.id, trip.customer)));
  expect(all.every((s) => s.status === 200)).toBe(true);
  expect((await watch(trip.id, trip.customer)).status).toBe(429);
  all[0]!.close();
  await vi.waitFor(async () => expect((await watch(trip.id, trip.customer)).status).toBe(200));
});

/** Holds back the first matching answer: the value is read now but handed over only after release(). */
function holdFirst(target: any, method: string, matches: (...args: any[]) => boolean) {
  const real = target[method].bind(target);
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const read = new Promise<void>((r) => { reached = r; });
  let held = false;
  vi.spyOn(target, method).mockImplementation((async (...args: any[]) => {
    if (held || !matches(...args)) return real(...args);
    held = true;
    const value = await real(...args);
    reached();
    await gate;
    return value;
  }) as any);
  return { read, release };
}

test('ORDERING: a position that arrives while the snapshot is being read is not overwritten by it', async () => {
  const trip = await assigned();
  const newer = { lat: trip.shop.lat + 0.02, lng: trip.shop.lng };
  const slow = holdFirst(redis, 'geopos', (_key, rider) => rider === trip.rider.id);
  const connecting = watch(trip.id, trip.customer);
  await slow.read; // the old position is in hand, not yet used
  await ping(trip.rider, newer);
  await new Promise((done) => setTimeout(done, 100)); // its announcement has arrived
  slow.release();
  const s = await connecting;
  const first = await s.until((m) => m.type === 'snapshot');
  expect(first.rider_location!.lat).toBeCloseTo(newer.lat, 4);
  expect(s.messages[0]).toBe(first);
});

test('ORDERING: nothing is missed when Redis is slow to start listening', async () => {
  const trip = await assigned();
  const tracker = createTracker({ refreshMs: 3_600_000 }); // no refresh to hide a mistake
  const real = tracker.redisConnection.subscribe.bind(tracker.redisConnection) as (...channels: string[]) => Promise<unknown>;
  const newer = { lat: trip.shop.lat + 0.02, lng: trip.shop.lng };
  vi.spyOn(tracker.redisConnection, 'subscribe').mockImplementation((async (channel: string) => {
    await new Promise((done) => setTimeout(done, 150));
    // Announced while nobody is listening yet, so only a read that comes AFTER listening can see it.
    if (channel === orderChannel(trip.id)) await move(trip.id, 'PICKED_UP', trip.rider);
    else await ping(trip.rider, newer);
    return real(channel);
  }) as any);
  const got: TrackingMessage[] = [];
  try {
    await tracker.join(trip.id, { send: (m) => { got.push(m); }, end: () => {} });
    expect(got[0]!.status).toBe('PICKED_UP');
    expect(got[0]!.rider_location!.lat).toBeCloseTo(newer.lat, 4);
  } finally { tracker.stop(); }
});

test('ORDERING: an old order row that arrives late cannot undo a newer status', async () => {
  const trip = await placed();
  const tracker = createTracker({ refreshMs: 3_600_000 });
  const got: { m: TrackingMessage; id: string | undefined }[] = [];
  const watcher = { send: (m: TrackingMessage, id?: string) => { got.push({ m, id }); }, end: () => {} };
  try {
    const slow = holdFirst(pool, 'query', (sql, args) => /AS steps/.test(String(sql)) && args[0][0] === trip.id);
    const slowJoin = tracker.join(trip.id, watcher); // has read PLACED, and is stuck
    await slow.read;
    await move(trip.id, 'ACCEPTED', trip.restaurant); // announced, read and kept while the first read is stuck
    await vi.waitFor(async () => expect((await pool.query('SELECT status FROM orders WHERE id = $1', [trip.id])).rows[0].status).toBe('ACCEPTED'));
    await new Promise((done) => setTimeout(done, 100));
    slow.release();
    await slowJoin;
    await move(trip.id, 'READY', trip.restaurant);
    await vi.waitFor(() => expect(got.at(-1)!.m.status).toBe('READY'));
    expect(got.map((g) => g.m.status)).toEqual(['ACCEPTED', 'READY']); // never PLACED after ACCEPTED was known
    const versions = got.map((g) => Number(g.id!.split('-')[0]));
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
  } finally { tracker.stop(); }
});

test('ORDERING: the version follows commit order even when updated_at does not', async () => {
  const { id } = await placed();
  const [a, b] = [await pool.connect(), await pool.connect()];
  try {
    await a.query('BEGIN'); // starts first...
    await a.query('SELECT 1');
    await b.query('BEGIN');
    const first = await b.query(`UPDATE orders SET status = 'ACCEPTED', updated_at = now() WHERE id = $1 RETURNING version, updated_at`, [id]);
    const waiting = a.query(`UPDATE orders SET status = 'READY', updated_at = now() WHERE id = $1 RETURNING version, updated_at`, [id]); // ...but writes last
    await new Promise((done) => setTimeout(done, 50));
    await b.query('COMMIT');
    const last = await waiting;
    await a.query('COMMIT');
    expect(last.rows[0].version).toBeGreaterThan(first.rows[0].version);
    expect(last.rows[0].updated_at.getTime()).toBeLessThanOrEqual(first.rows[0].updated_at.getTime());
  } finally { a.release(); b.release(); }
});

test('RECOVERY: a lost announcement is repaired by the regular refresh', async () => {
  const trip = await assigned();
  const tracker = createTracker({ refreshMs: 200 });
  const got: TrackingMessage[] = [];
  try {
    await tracker.join(trip.id, { send: (m) => { got.push(m); }, end: () => {} });
    await pool.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`, [trip.id]); // saved, never announced
    await vi.waitFor(() => expect(got.at(-1)!.status).toBe('PICKED_UP'), { timeout: 2000 });
  } finally { tracker.stop(); }
});

test('RECOVERY: after losing Redis the tracker listens again and catches up', async () => {
  const trip = await assigned();
  const tracker = createTracker({ refreshMs: 3_600_000 });
  const got: TrackingMessage[] = [];
  try {
    await tracker.join(trip.id, { send: (m) => { got.push(m); }, end: () => {} });
    tracker.redisConnection.disconnect(true); // cut the connection; it reconnects by itself
    await pool.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`, [trip.id]);
    await vi.waitFor(() => expect(got.at(-1)!.status).toBe('PICKED_UP'), { timeout: 3000 });
    await ping(trip.rider, { lat: trip.shop.lat + 0.01, lng: trip.shop.lng });
    await vi.waitFor(() => expect(got.at(-1)!.type).toBe('location'), { timeout: 2000 });
  } finally { tracker.stop(); }
});

test('RECONNECT: the client returns by itself after a server restart and sees what it missed', async () => {
  const trip = await placed();
  let server = await buildApp({ logger: false });
  await server.listen({ port: 0 });
  const { port } = server.server.address() as AddressInfo;
  const got: TrackingMessage[] = [];
  const waits: number[] = [];
  const result = trackOrder(`http://127.0.0.1:${port}`, trip.id, trip.customer.token, {
    onMessage: (m) => { got.push(m); }, onWait: (ms) => { waits.push(ms); }, firstWaitMs: 100,
  });
  await vi.waitFor(() => expect(got).toHaveLength(1));
  const closing = Date.now();
  await server.close(); // an open stream must not hold up a deploy
  expect(Date.now() - closing).toBeLessThan(2000);
  await move(trip.id, 'ACCEPTED', trip.restaurant); // missed: nobody is connected
  server = await buildApp({ logger: false });
  await server.listen({ port });
  await vi.waitFor(() => expect(got.at(-1)).toMatchObject({ type: 'snapshot', status: 'ACCEPTED' }), { timeout: 8000 });
  await move(trip.id, 'CANCELLED', trip.restaurant);
  expect(await result).toBe('finished');
  expect(waits.length).toBeGreaterThan(0);
  await server.close();
}, 15_000);

test('RECONNECT: the client gives up on a refusal, and waits grow but stay random and limited', async () => {
  const [mine, theirs] = await Promise.all([placed(), placed()]);
  expect(await trackOrder(url, mine.id, theirs.customer.token, { onMessage: () => {} })).toBe('HTTP 403');
  expect(await trackOrder(url, mine.id, 'nonsense', { onMessage: () => {} })).toBe('HTTP 401');
  for (const [attempt, limit] of [[0, 1000], [1, 2000], [3, 8000], [5, 30_000], [40, 30_000]] as const) {
    const waits = Array.from({ length: 300 }, () => waitBefore(attempt));
    expect(Math.max(...waits)).toBeLessThanOrEqual(limit);
    expect(Math.max(...waits)).toBeGreaterThan(limit * 0.8);
    expect(Math.min(...waits)).toBeLessThan(limit * 0.2);
  }
});

test('a client that stops reading is cut off instead of filling the memory', async () => {
  const trip = await assigned();
  const socket = connect(Number(new URL(url).port), '127.0.0.1');
  socket.on('error', () => {});
  socket.pause();
  socket.write(`GET /api/orders/${trip.id}/track HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${trip.customer.token}\r\n\r\n`);
  await vi.waitFor(async () => expect(await listeners(orderChannel(trip.id))).toBe(1));
  const start = Date.now();
  for (let round = 0; round < 40 && await listeners(orderChannel(trip.id)); round++) {
    const batch = redis.pipeline();
    for (let i = 0; i < 500; i++) batch.publish(riderChannel(trip.rider.id), JSON.stringify({ ...trip.shop, at: start + round * 500 + i }));
    await batch.exec();
  }
  await vi.waitFor(async () => expect(await listeners(orderChannel(trip.id))).toBe(0));
  socket.destroy();
}, 20_000);

test('the stream is documented and asks proxies not to hold it back', async () => {
  const trip = await placed();
  const s = await watch(trip.id, trip.customer);
  expect(s.res.headers.get('cache-control')).toContain('no-transform');
  expect(s.res.headers.get('x-accel-buffering')).toBe('no');
  await s.until(() => true);
  expect(s.raw()).toMatch(/^retry: \d{4}\n\n/);
  const doc = (await t.call('GET', '/docs/json')).body.paths['/api/orders/{id}/track'].get;
  expect(Object.keys(doc.responses['200'].content)).toEqual(['text/event-stream']);
  expect(doc.security).toEqual([{ bearerAuth: [] }]);
});
