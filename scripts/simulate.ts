// Plays a busy city against a running API, through public endpoints only.
// Usage: npm run simulate -- [api url] [orders] [riders] [seconds]
// Some riders refuse, ignore the offer, answer too late, or answer twice. Every customer follows their order live.
// TRACK_URL sends the live streams to a second API process.
// BATCHES=true builds a city where orders often fit together: few restaurants, customers of one restaurant living in the
// same direction, riders who go to the restaurant, wait there, and take two orders at once when they are offered.
// RUSH=true plays a dinner rush: riders carry one order, there are fewer of them than needed, and every way takes as long
// as it is far, 40 times faster than in real life. The worker needs SURGE_WAIT_WEIGHT=40 then, because waiting is faster too.
import { randomUUID } from 'node:crypto';
import { sign } from '../src/webhook-signature.ts';
import { trackOrder } from './track.ts';

const [url = 'http://localhost:4000', orderCount = '300', riderCount = '100', seconds = '120'] = process.argv.slice(2);
const secret = process.env.PAYMENT_WEBHOOK_SECRET;
if (!secret) throw new Error('Set PAYMENT_WEBHOOK_SECRET in .env');
const GRACE_MS = process.env.RUSH === 'true' ? 240_000 : 100_000; // after the last order is placed
const near = { lat: 12.9716, lng: 77.5946 };
const batches = process.env.BATCHES === 'true';
const rush = process.env.RUSH === 'true';
const SPEEDUP = 40;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const between = (a: number, b: number) => a + Math.random() * (b - a);

type Person = { id: string; token: string };
const latencies: number[] = [];
const problems = new Map<string, number>();
const note = (what: string) => problems.set(what, (problems.get(what) ?? 0) + 1);

async function call(method: string, path: string, who?: Person, body?: unknown, headers: Record<string, string> = {}) {
  const raw = body === undefined ? undefined : JSON.stringify(body);
  const started = performance.now();
  try {
    const res = await fetch(url + path, {
      method, body: raw,
      headers: { ...(raw && { 'content-type': 'application/json' }), ...(who && { authorization: `Bearer ${who.token}` }), ...headers },
    });
    const json = await res.json() as any;
    latencies.push(performance.now() - started);
    if (res.status >= 500) note(`HTTP ${res.status}`);
    return { status: res.status, body: json, code: json?.error?.code as string | undefined };
  } catch {
    note('connection failed');
    return { status: 0, body: {} as any, code: 'NO_ANSWER' };
  }
}

const made = await call('POST', '/api/eval/actors', undefined,
  { riders: Number(riderCount), restaurants: 20, customers: 50, near, rider_capacity: rush ? 1 : 2 });
if (made.status !== 200) throw new Error(`Could not create actors: ${made.status}`);
const { riders, restaurants, customers } = made.body as { riders: (Person & { capacity: number })[]; restaurants: Person[]; customers: Person[] };

type Place = { lat: number; lng: number };
const shift = (from: Place, meters: number, angle: number): Place => ({
  lat: from.lat + (meters * Math.cos(angle)) / 111_195,
  lng: from.lng + (meters * Math.sin(angle)) / 111_195 / Math.cos((from.lat * Math.PI) / 180),
});
const apart = (a: Place, b: Place) =>
  Math.hypot(a.lat - b.lat, (a.lng - b.lng) * Math.cos((a.lat * Math.PI) / 180)) * 111_195;
const ride = (a: Place, b: Place) => sleep((apart(a, b) * 1.3 * 3.6 * 1000) / 20 / SPEEDUP); // 20 km/h, as in src/eta.ts
/** The same scattered places in every run, so that two runs can be compared. */
const scattered = (i: number, radius: number) => shift(near, radius * Math.sqrt((i * 0.618034 + 0.1) % 1), i * 2.399963);
/** Restaurants whose place we know, each with the direction its customers live in. */
const shops = new Map<string, { at: Place; angle: number }>();
if (batches || rush) {
  restaurants.length = 0;
  for (let i = 0; i < (rush ? 14 : 6); i++) {
    const location = rush ? scattered(i, 3500) : shift(near, 900, (i / 6) * 2 * Math.PI);
    const { body } = await call('POST', '/api/auth/register', undefined,
      { email: `sim-${randomUUID()}@example.com`, password: randomUUID(), name: 'Sim restaurant', role: 'restaurant', location });
    restaurants.push(body);
    shops.set(body.id, { at: location, angle: Math.random() * 2 * Math.PI });
  }
}
const trips = new Map<string, { from: Place; to: Place }>(); // order -> its way, when known
const rushed = { way: [] as number[], door: [] as number[] };
const batch = { pairs_taken: 0, joins_taken: 0, not_available: 0, left_behind: 0 };

const acceptedBy = new Map<string, Set<string>>(); // order -> every rider told "yes, it is yours"
const readyAt = new Map<string, number>();
const firstOffer = new Map<string, number>();
const delivered = new Set<string>();
const streams: Promise<unknown>[] = [];
const pingSent = new Map<number, number>(); // latitude -> when the rider sent it; random, so it identifies the ping
const pingDelays: number[] = [];
let streamsFinished = 0;
let reconnects = 0;
const stopStreams = new AbortController();
const answers = { accepted: 0, refused: 0, ignored: 0, late: 0, twice: 0 };
let lateAccepted = 0;
let overCapacity = 0;
let done = false;

async function customer(i: number) {
  await sleep((i / Number(orderCount)) * Number(seconds) * 1000);
  const who = customers[i % customers.length]!;
  const shop = restaurants[i % restaurants.length]!;
  const known = shops.get(shop.id);
  const drop = known && (rush ? shift(known.at, 500 + ((i * 0.414214) % 1) * 2000, i * 1.7)
    : shift(known.at, between(600, 1200), known.angle + between(-0.1, 0.1)));
  const order = await call('POST', '/api/orders', who, { restaurant_id: shop.id, items: [{ name: 'Biryani', price: 250 }], ...(drop && { drop }) },
    { 'idempotency-key': randomUUID() });
  if (order.status !== 201) return note(`order not created: ${order.status} ${order.code}`);
  const id = order.body.id as string;
  if (known && drop) trips.set(id, { from: known.at, to: drop });
  const seen: string[] = [];
  let lastPing: number | undefined;
  streams.push(trackOrder(process.env.TRACK_URL ?? url, id, who.token, {
    signal: stopStreams.signal,
    onWait: () => { reconnects++; },
    onMessage: (m) => {
      if (m.order_id !== id) note('LEAK: message about another order');
      if (m.rider_id && acceptedBy.has(id) && !acceptedBy.get(id)!.has(m.rider_id)) note('stream names the wrong rider');
      if (m.rider_location && !m.rider_id) note('location without a rider');
      if (seen.at(-1) !== m.status) seen.push(m.status);
      const sent = m.rider_location && pingSent.get(m.rider_location.lat);
      // Only the first time: a new ETA because of the other order in a batch repeats the last known position.
      if (m.type === 'location' && sent && sent !== lastPing) pingDelays.push(performance.now() - sent);
      if (sent) lastPing = sent;
    },
  }).then((end) => {
    const order = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
    const places = seen.map((s) => order.indexOf(s));
    if (places.some((p, i) => i > 0 && p <= places[i - 1]!)) note(`stream went backwards: ${seen}`);
    if (end === 'finished' && seen.at(-1) === 'DELIVERED') streamsFinished++; else note(`stream ended as ${end} at ${seen.at(-1)}`);
  }));
  const event = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: id, amount: order.body.total } };
  const paid = await call('POST', '/api/payments/webhook', undefined, event, { 'x-signature': sign(secret!, Buffer.from(JSON.stringify(event))) });
  if (paid.status !== 200) note(`payment refused: ${paid.status}`);
  for (const status of ['ACCEPTED', 'READY']) {
    if (status === 'READY') readyAt.set(id, performance.now());
    const moved = await call('POST', `/api/orders/${id}/status`, shop, { status });
    if (moved.status !== 200) note(`${status} refused: ${moved.status} ${moved.code}`);
  }
}

async function rider(me: Person & { capacity: number }, index: number) {
  const at = rush ? scattered(index + 5, 3000) : { lat: near.lat + between(-0.012, 0.012), lng: near.lng + between(-0.012, 0.012) };
  const seen = new Set<string>();
  let holding = 0; // lowered when delivery is SENT, so it never overstates what the server allowed
  const answer = (offerId: string, what: string) => call('POST', `/api/riders/${me.id}/offers/${offerId}/${what}`, me);

  async function handle(offer: { offer_id: string; order_id: string }) {
    const mood = Math.random();
    await sleep(between(200, 2000));
    if (mood < 0.10) { answers.refused++; await answer(offer.offer_id, 'reject'); return; }
    if (mood < 0.13) { answers.ignored++; return; }
    if (mood < 0.16) {
      answers.late++;
      await sleep(31_000);
      if ((await answer(offer.offer_id, 'accept')).status === 200) lateAccepted++;
      return;
    }
    const twice = mood < 0.30;
    if (twice) answers.twice++;
    const replies = await Promise.all(Array.from({ length: twice ? 2 : 1 }, () => answer(offer.offer_id, 'accept')));
    if (!replies.some((r) => r.status === 200)) {
      // Correct when this rider has collected the other order of the batch meanwhile.
      if (batches && replies[0]!.code === 'OFFER_CANCELLED') { batch.left_behind++; return; }
      return note(`accept refused: ${replies[0]!.status} ${replies[0]!.code}`);
    }
    if (joins.has(offer.offer_id)) batch.joins_taken++;
    await deliver(offer);
  }

  async function handleBatch(b: { batch_id: string; orders: { offer_id: string; order_id: string }[] }) {
    await sleep(between(200, 2000));
    const taken = await call('POST', `/api/riders/${me.id}/batches/${b.batch_id}/accept`, me);
    if (taken.status !== 200) { if (taken.status === 409) batch.not_available++; else note(`batch refused: ${taken.status} ${taken.code}`); return; }
    batch.pairs_taken++;
    await Promise.all(b.orders.map(deliver));
  }

  async function deliver(offer: { order_id: string }) {
    answers.accepted++;
    if (!acceptedBy.has(offer.order_id)) acceptedBy.set(offer.order_id, new Set());
    acceptedBy.get(offer.order_id)!.add(me.id);
    if (++holding > me.capacity) overCapacity++;
    const trip = trips.get(offer.order_id);
    if (rush && trip) {
      rushed.way.push(apart(at, trip.from));
      await ride(at, trip.from);
    }
    if (trip) Object.assign(at, shift(trip.from, between(0, 20), between(0, 6)));
    await sleep(rush ? 120_000 / SPEEDUP : trip ? between(5000, 14_000) : between(3000, 8000));
    const picked = await call('POST', `/api/orders/${offer.order_id}/status`, me, { status: 'PICKED_UP' });
    if (picked.status !== 200) note(`PICKED_UP refused: ${picked.status} ${picked.code}`);
    if (rush && trip) await ride(trip.from, trip.to);
    if (trip) Object.assign(at, trip.to);
    await sleep(rush ? 120_000 / SPEEDUP : between(10_000, 25_000));
    holding--;
    const dropped = await call('POST', `/api/orders/${offer.order_id}/status`, me, { status: 'DELIVERED' });
    if (rush) rushed.door.push(performance.now() - readyAt.get(offer.order_id)!);
    if (dropped.status === 200) delivered.add(offer.order_id); else note(`DELIVERED refused: ${dropped.status} ${dropped.code}`);
  }

  const pings = (async () => {
    await sleep(between(0, 5000));
    while (!done) {
      at.lat += between(-0.0003, 0.0003); at.lng += between(-0.0003, 0.0003);
      pingSent.set(at.lat, performance.now());
      await call('POST', `/api/riders/${me.id}/location`, me, at);
      await sleep(5000);
    }
  })();
  const work: Promise<unknown>[] = [];
  const joins = new Set<string>();
  while (!done) {
    if (batches) {
      for (const b of (await call('GET', `/api/riders/${me.id}/batches`, me)).body.batches ?? []) {
        const open = b.orders.filter((o: { status: string }) => o.status === 'PENDING');
        if (open.length === 1) joins.add(open[0].offer_id);
        if (open.length < 2 || open.some((o: { offer_id: string }) => seen.has(o.offer_id)) || Math.random() < 0.3) continue; // some answer one by one
        for (const o of open) { seen.add(o.offer_id); if (!firstOffer.has(o.order_id)) firstOffer.set(o.order_id, performance.now()); }
        work.push(handleBatch(b));
      }
    }
    const { body } = await call('GET', `/api/riders/${me.id}/offers`, me);
    for (const offer of body.offers ?? []) {
      if (seen.has(offer.offer_id)) continue;
      seen.add(offer.offer_id);
      if (!firstOffer.has(offer.order_id)) firstOffer.set(offer.order_id, performance.now());
      work.push(handle(offer));
    }
    await sleep(between(800, 1200));
  }
  await Promise.all([pings, ...work]);
}

const started = performance.now();
const everyone = riders.map(rider);
const placing = Promise.all(Array.from({ length: Number(orderCount) }, (_, i) => customer(i)));
const progress = setInterval(() => console.log(
  `${Math.round((performance.now() - started) / 1000)} s: ready ${readyAt.size}, assigned ${acceptedBy.size}, delivered ${delivered.size}`), 20_000);
await placing;
const giveUp = performance.now() + GRACE_MS;
while (delivered.size < readyAt.size && performance.now() < giveUp) await sleep(500);
const took = (performance.now() - started) / 1000;
done = true;
clearInterval(progress);
setTimeout(() => stopStreams.abort(), 35_000).unref(); // longer than the longest reconnect wait
await Promise.all([...everyone, ...streams]);

const at = (values: number[], q: number) => Math.round(values.sort((a, b) => a - b)[Math.floor(values.length * q)] ?? NaN);
const waits = [...firstOffer].flatMap(([id, t]) => (readyAt.has(id) ? [t - readyAt.get(id)!] : []));
const doubles = [...acceptedBy.values()].filter((r) => r.size > 1).length;
console.log(JSON.stringify({
  orders_ready: readyAt.size, orders_assigned: acceptedBy.size, orders_delivered: delivered.size,
  double_assignments: doubles, over_capacity: overCapacity, late_accepts_allowed: lateAccepted,
  answers, ...(batches && { batch }),
  ...(rush && { rush: { way_to_restaurant_m: Math.round(rushed.way.reduce((a, b) => a + b, 0) / rushed.way.length),
    ready_to_door_s: { avg: Math.round(rushed.door.reduce((a, b) => a + b, 0) / rushed.door.length / 1000),
      p95: Math.round(at(rushed.door, 0.95) / 1000), max: Math.round(at(rushed.door, 0.9999) / 1000) } } }), seconds: Math.round(took),
  ready_to_offer_seen_ms: { p50: at(waits, 0.5), p95: at(waits, 0.95), max: at(waits, 0.9999) },
  requests: latencies.length, request_ms: { p50: at(latencies, 0.5), p99: at(latencies, 0.99) },
  live_streams: { finished: streamsFinished, reconnects, pings_seen: pingDelays.length,
    ping_to_customer_ms: { p50: at(pingDelays, 0.5), p95: at(pingDelays, 0.95), p99: at(pingDelays, 0.99) } },
  problems: Object.fromEntries(problems),
}, null, 2));
const ok = !doubles && !overCapacity && !lateAccepted && delivered.size === Number(orderCount)
  && streamsFinished === Number(orderCount) && ![...problems.keys()].some((p) => /LEAK|wrong rider|backwards/.test(p));
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
