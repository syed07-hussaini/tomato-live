import { Redis } from 'ioredis';
import { orderChannel, riderChannel } from './announce.ts';
import { config } from './config.ts';
import { pool } from './db.ts';
import { AppError } from './errors.ts';
import { etaSeconds, sharedEtaSeconds } from './eta.ts';
import type { Status } from './order-state.ts';
import { getRiderLocation, OFFLINE_AFTER_MS, type RiderPosition } from './rider-locations.ts';
import type { Location } from './schemas.ts';

const STALE_AFTER_MS = 20_000; // riders ping every 5 s, so this is about four missed pings

type TrackedOrder = {
  id: string; version: number; status: Status; rider_id: string | null;
  restaurant: Location; drop: Location; steps: Status[]; // every status so far, oldest first
  partner?: Partner;
};
/** The other order of a batch. Used only to calculate the ETA; its customer's details are never sent. */
type Partner = { version: number; status: Status; rider_id: string | null; goesFirst: boolean; restaurant: Location; drop: Location };
type Position = RiderPosition & { riderId: string };
type Watcher = { send(message: TrackingMessage, id?: string): void; end(): void };
/** One order that at least one person on this process is watching. */
type Topic = {
  orderId: string;
  users: number; // watchers plus people still connecting; at 0 we stop listening
  listening: Promise<unknown>;
  watchers: Set<Watcher>;
  order?: TrackedOrder;
  position?: Position;
  lastFreshness?: string;
};

export type TrackingMessage = {
  type: 'snapshot' | 'status' | 'location';
  order_id: string; status: Status; rider_id: string | null;
  rider_location: (Location & { updated_at: string; stale: boolean }) | null;
  eta_seconds: number | null; eta_at: string | null; sent_at: string;
};

export const isFinished = (status: Status) => status === 'DELIVERED' || status === 'CANCELLED';
const riderIsShared = (status: Status) => status === 'READY' || status === 'PICKED_UP';

/** What we may say about the rider: nothing, a current position, or an old one. */
function freshnessOf(order: TrackedOrder | undefined, position: Position | undefined, now = Date.now()): 'none' | 'fresh' | 'stale' {
  if (!order || !position || position.riderId !== order.rider_id || !riderIsShared(order.status)) return 'none';
  const age = now - position.at;
  return age >= OFFLINE_AFTER_MS ? 'none' : age >= STALE_AFTER_MS ? 'stale' : 'fresh';
}

function etaOf(order: TrackedOrder, rider: Location, status: Status): number {
  const p = order.partner;
  const pickedUp = status === 'PICKED_UP';
  if (!p || p.rider_id !== order.rider_id || !riderIsShared(p.status)) return etaSeconds(rider, order.restaurant, order.drop, pickedUp);
  const mine = { ...order, pickedUp };
  const other = { ...p, pickedUp: p.status === 'PICKED_UP' };
  return p.goesFirst ? sharedEtaSeconds(rider, [other, mine])[1]! : sharedEtaSeconds(rider, [mine, other])[0]!;
}

function describe(type: TrackingMessage['type'], order: TrackedOrder, position: Position | undefined, status = order.status): TrackingMessage {
  const now = Date.now();
  const known = riderIsShared(status) ? freshnessOf(order, position, now) : 'none';
  const at = known === 'none' ? null : position!;
  const eta = at && etaOf(order, at, status);
  return {
    type, order_id: order.id, status, rider_id: order.rider_id,
    rider_location: at && { lat: at.lat, lng: at.lng, updated_at: new Date(at.at).toISOString(), stale: known === 'stale' },
    eta_seconds: eta, eta_at: eta === null ? null : new Date(now + eta * 1000).toISOString(),
    sent_at: new Date(now).toISOString(),
  };
}

/** The same picture a tracking customer gets, once. */
export async function readTracking(orderId: string): Promise<TrackingMessage> {
  const [order] = await readOrders([orderId]);
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'No order with this id');
  const p = order.rider_id && riderIsShared(order.status) ? await getRiderLocation(order.rider_id) : null;
  return describe('snapshot', order, p ? { ...p, riderId: order.rider_id! } : undefined);
}

async function readOrders(ids: string[]): Promise<TrackedOrder[]> {
  const { rows } = await pool.query(
    `SELECT o.id, o.version, o.status, o.rider_id, o.drop_lat, o.drop_lng, u.lat, u.lng,
            ARRAY(SELECT e.to_status FROM order_events e WHERE e.order_id = o.id ORDER BY e.id) AS steps, to_json(p) AS partner
       FROM orders o JOIN users u ON u.id = o.restaurant_id
       LEFT JOIN LATERAL (
         SELECT x.version, x.status, x.rider_id, theirs.batch_position = 1 AS goes_first, x.drop_lat, x.drop_lng, r.lat, r.lng
           FROM offers mine JOIN offers theirs ON theirs.batch_id = mine.batch_id AND theirs.id <> mine.id
           JOIN orders x ON x.id = theirs.order_id JOIN users r ON r.id = x.restaurant_id
          WHERE mine.order_id = o.id AND mine.batch_id IS NOT NULL) p ON true
      WHERE o.id = ANY($1::uuid[])`, [ids]);
  return rows.map((r) => ({
    id: r.id, version: r.version, status: r.status, rider_id: r.rider_id, steps: r.steps,
    restaurant: { lat: r.lat, lng: r.lng }, drop: { lat: r.drop_lat, lng: r.drop_lng },
    ...(r.partner && { partner: {
      version: r.partner.version, status: r.partner.status, rider_id: r.partner.rider_id, goesFirst: r.partner.goes_first,
      restaurant: { lat: r.partner.lat, lng: r.partner.lng }, drop: { lat: r.partner.drop_lat, lng: r.partner.drop_lng },
    } }),
  }));
}

/**
 * Follows orders for the people connected to THIS process.
 *
 * Ordering: Redis messages only say "something is newer". What we send comes from two values that can only move
 * forward: the order (by version) and the rider's position (by Redis time). Whatever arrives late is ignored,
 * so a slow snapshot can never replace something newer.
 */
export function createTracker({ refreshMs = 30_000, freshnessMs = 5_000 } = {}) {
  const topics = new Map<string, Topic>();
  const byRider = new Map<string, Set<Topic>>();

  // A Redis connection that listens cannot do anything else, so this needs its own. It retries forever, and
  // waits a random time so that many processes do not all return to a restarted Redis at once.
  const sub = new Redis(config.REDIS_URL, {
    family: 0, maxRetriesPerRequest: null, commandTimeout: 5000, autoResubscribe: false,
    retryStrategy: (attempt) => 50 + Math.random() * Math.min(5000, 100 * 2 ** Math.min(attempt, 10)),
  });
  sub.on('error', (err) => console.error('Tracking Redis error:', err.message));
  const logFailure = (what: string) => (err: unknown) => console.error(`Tracking: ${what} failed:`, err);

  // --- What we send ---

  const freshness = (t: Topic) => freshnessOf(t.order, t.position);
  const message = (t: Topic, type: TrackingMessage['type'], status?: Status) => describe(type, t.order!, t.position, status);
  const eventId = (t: Topic) => `${t.order!.version}-${isFinished(t.order!.status) ? 0 : t.position?.at ?? 0}`;

  function broadcast(t: Topic, type: 'status' | 'location', status?: Status) {
    t.lastFreshness = freshness(t);
    const m = message(t, type, status);
    // A step on the way has no id: the id means "I have everything up to here", which is not true yet.
    const id = status ? undefined : eventId(t);
    for (const w of [...t.watchers]) w.send(m, id);
  }

  // --- Taking in news: only newer values are kept ---

  /** True if this position is newer than what we had. */
  function keepPosition(t: Topic, riderId: string, p: RiderPosition): boolean {
    if (t.position?.riderId === riderId && p.at <= t.position.at) return false;
    t.position = { ...p, riderId };
    return true;
  }

  function keepOrder(t: Topic, order: TrackedOrder, positionIsNew: boolean) {
    const before = t.order;
    if (before && order.version <= before.version) {
      // The order is the same, but the other order of its batch may have moved on, which changes the ETA.
      const partnerIsNew = order.version === before.version && (order.partner?.version ?? -1) > (before.partner?.version ?? -1);
      if (partnerIsNew) t.order = order;
      if (positionIsNew || (partnerIsNew && order.partner!.rider_id === order.rider_id)) broadcast(t, 'location');
      return;
    }
    t.order = order;
    if (!before) return; // first read: every watcher gets a snapshot when joining
    // Two quick changes can be read together. Report each step, so nobody misses ACCEPTED on the way to READY.
    for (const step of order.steps.slice(before.steps.length, -1)) broadcast(t, 'status', step);
    broadcast(t, 'status');
    if (isFinished(order.status)) for (const w of [...t.watchers]) w.end();
  }

  async function takeIn(t: Topic, order: TrackedOrder) {
    let positionIsNew = false;
    if (order.rider_id && riderIsShared(order.status)) {
      await listenToRider(t, order.rider_id); // listen first, then read: nothing falls in between
      const p = await getRiderLocation(order.rider_id);
      if (p) positionIsNew = keepPosition(t, order.rider_id, p);
    }
    keepOrder(t, order, positionIsNew);
  }

  async function refresh(t: Topic) {
    const [order] = await readOrders([t.orderId]);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'No order with this id');
    await takeIn(t, order);
  }

  /** One query for all watched orders, however many people are watching. */
  async function refreshAll() {
    if (!topics.size) return;
    const orders = await readOrders([...topics.keys()]);
    await Promise.all(orders.map(async (order) => {
      const t = topics.get(order.id);
      if (t) await takeIn(t, order).catch(logFailure('refresh'));
    }));
  }

  sub.on('message', (channel: string, text: string) => {
    const id = channel.slice(channel.indexOf(':') + 1);
    if (channel === orderChannel(id)) {
      const t = topics.get(id);
      if (t) refresh(t).catch(logFailure('refresh'));
      return;
    }
    const p = JSON.parse(text) as RiderPosition;
    for (const t of byRider.get(id) ?? []) {
      // Before the order is loaded this only fills t.position, which is the buffer the snapshot is built from.
      if (keepPosition(t, id, p) && t.order?.rider_id === id && riderIsShared(t.order.status)) broadcast(t, 'location');
    }
  });

  // --- Listening and letting go ---

  async function listenToRider(t: Topic, riderId: string) {
    if (!topics.has(t.orderId)) return; // everyone left while we were reading
    if (!byRider.has(riderId)) byRider.set(riderId, new Set());
    byRider.get(riderId)!.add(t);
    await sub.subscribe(riderChannel(riderId)); // repeating a subscribe is harmless
  }

  function open(orderId: string): Topic {
    const t: Topic = { orderId, users: 0, watchers: new Set(), listening: sub.subscribe(orderChannel(orderId)) };
    topics.set(orderId, t);
    return t;
  }

  function release(t: Topic) {
    if (--t.users > 0) return;
    topics.delete(t.orderId);
    const unused = [orderChannel(t.orderId)];
    for (const [riderId, set] of byRider) {
      if (set.delete(t) && !set.size) { byRider.delete(riderId); unused.push(riderChannel(riderId)); }
    }
    if (sub.status === 'end') return; // stopping: Redis has dropped the subscriptions already
    sub.unsubscribe(...unused).catch(logFailure('unsubscribe'));
  }

  /** Sends a fresh snapshot, then every change. Returns the function that stops it. Check permission before calling. */
  async function join(orderId: string, watcher: Watcher): Promise<() => void> {
    const t = topics.get(orderId) ?? open(orderId);
    t.users++;
    try {
      await t.listening; // listen first...
      await refresh(t);  // ...then read
    } catch (err) {
      release(t);
      throw err;
    }
    // No await from here on, so no event can slip in between the snapshot and the first live message.
    t.watchers.add(watcher);
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      t.watchers.delete(watcher);
      release(t);
    };
    t.lastFreshness = freshness(t);
    watcher.send(message(t, 'snapshot'), eventId(t));
    if (isFinished(t.order!.status)) watcher.end();
    return leave;
  }

  // Redis forgets who was listening when the connection drops, and messages sent meanwhile are lost.
  let connectedBefore = false;
  sub.on('ready', async () => {
    if (!connectedBefore) { connectedBefore = true; return; }
    try {
      const channels = [...[...topics.keys()].map(orderChannel), ...[...byRider.keys()].map(riderChannel)];
      if (channels.length) await sub.subscribe(...channels);
      await refreshAll();
    } catch (err) {
      logFailure('resubscribe')(err);
    }
  });

  const timers = [
    setInterval(() => { refreshAll().catch(logFailure('refresh')); }, refreshMs),
    // A silent rider sends no message, so time itself has to be checked: fresh, then stale, then gone.
    setInterval(() => {
      for (const t of topics.values()) if (t.order && t.lastFreshness !== freshness(t)) broadcast(t, 'location');
    }, freshnessMs),
  ];

  return {
    join,
    size: () => ({ orders: topics.size, riders: byRider.size }),
    /** Ends every stream, so a deploy does not wait for them. Clients reconnect to the new version. */
    stop() {
      timers.forEach(clearInterval);
      sub.disconnect();
      for (const t of [...topics.values()]) for (const w of [...t.watchers]) w.end();
    },
    redisConnection: sub,
  };
}
