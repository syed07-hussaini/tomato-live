# Walkthrough notes

## Foundation

**Why two processes from one image?** The API must answer quickly; dispatch waits on riders for up to 30 seconds. Separate processes mean slow dispatch work never blocks a request, and each can be scaled or restarted alone. One image means they can never run different versions of the code.

**What does `withTransaction` guarantee?** All the queries inside commit together or none do. If a step throws, we ROLLBACK. If the ROLLBACK itself fails, the connection is destroyed instead of going back to the pool half-finished.

**What if two API instances start at once and both migrate?** `pg_advisory_xact_lock` makes the second wait. When it gets the lock, it sees the migration is already recorded and skips it.

**How do you know the worker is alive?** It writes a Redis key every 10 s that expires after 30 s. If the worker dies, the key disappears and `/health` shows `worker: down`.

**Why does Redis use `noeviction`?** The job queue lives in Redis. With an eviction policy, a full Redis could silently delete a dispatch job. We prefer a loud write error.

**Why is an unexpected error just "Something went wrong"?** Internal messages can expose SQL or secrets. The full error goes to the server log only.

## M1: login and roles

**How does the server know who is calling?** Login returns a JWT: the user's id and role, signed with a secret only the server has. Changing the role inside the token breaks the signature, so we answer 401. The weak point: a token cannot be withdrawn before it expires, so it lasts only 24 hours.

**401 or 403?** 401: we don't know who you are. 403: we know, and you are not allowed.

**How are passwords stored?** As a scrypt hash with a random salt. scrypt is slow on purpose, so guessing from a stolen database is expensive. The salt means two equal passwords get different hashes.

**Isn't `/api/eval/actors` a security hole?** In production, yes: it gives tokens to anyone. The brief requires it, so it exists only when `EVAL_HOOKS=true`, and it never creates admins.

## M2: orders

**A customer taps "Pay" twice. Why is there only one order?** Both requests carry the same Idempotency-Key, and the database has `UNIQUE (customer_id, idempotency_key)`. The second INSERT waits for the first to commit, then does nothing, and we return the first order.

**Why not check "does the key exist?" first and then insert?** Two requests can both check, both see nothing, and both insert. The unique rule checks and inserts as one step.

**Same key, different order?** We store a hash of the request. A different hash gets 422, so a client bug is not hidden.

**The restaurant accepts while the customer cancels. What happens?** `SELECT ... FOR UPDATE` locks the order row. One request goes first; the other waits, then sees the new status, finds its move illegal and gets 409. The test runs this race 15 times.

**Why is money stored as whole paise?** Floats are inexact: 0.1 + 0.2 is not 0.3. Integers are exact.

## M6: payments

**Anyone can call the webhook URL. How do you know it is the provider?** The provider and we share a secret. They compute an HMAC of the time and the body with it, and we compute the same. Without the secret nobody can produce a matching signature.

**Why use the raw body?** The signature covers the exact bytes. Parsing JSON and writing it again can change spaces or key order, and then a genuine signature would fail.

**An attacker records a real message and sends it again. What happens?** After 5 minutes the timestamp is too old: 401. Within 5 minutes the event id is already stored, so we answer 200 and change nothing. They cannot refresh the timestamp, because it is part of what is signed.

**Why 200 for a repeat, not an error?** Providers resend when they don't hear back. An error would make them keep retrying something we already handled.

**Two copies arrive at the same moment?** Both lock the order row, so they run one after the other. The second finds the event id already stored.

**What if the server crashes halfway?** Storing the event and marking the order paid are one transaction. Either both happened or neither did, so the provider's retry is safe.

**Why `timingSafeEqual` and not `===`?** `===` stops at the first wrong character, so response time hints at how much was right.

**The customer cancels just as the payment lands?** The row lock puts them in order. Either way the result is a cancelled order marked REFUND_DUE. The test runs this race 15 times.

## M3: rider locations

**Why Redis and not Postgres?** Pings are frequent and only the latest one matters. Redis overwrites one small entry in memory. Postgres would write every ping to disk and leave an old row version to clean up each time.

**How do location writes scale?** A ping is one Redis round trip and never touches Postgres; the signed token already proves who the rider is. 10,000 riders would be 2,000 pings per second, about what one laptop process handled. Beyond that: run more API copies (they share nothing but Redis), then split the keys by city.

**How does "nearest rider" work?** Redis GEO turns latitude and longitude into one number where nearby places usually have nearby numbers, and keeps riders sorted by it. A search reads only the area around the restaurant, not every rider.

**How does a rider go offline?** We store the time of the last ping. Every search ignores riders silent for 60 seconds, so the answer is right at once. The worker also removes them every 5 seconds, to keep the index small.

**A ping arrives exactly while the worker is removing that rider?** The removal is a Lua script, which Redis runs as one step. The ping is handled fully before it (rider stays) or fully after it (rider comes back online).

**What if Redis loses its data?** Riders look offline for at most 5 seconds, until their next ping. Orders and payments are in Postgres and are not affected.

## M4: dispatch

The code is `src/offers.ts` (the rules) and `src/dispatch-queue.ts` (what triggers them).

### The path of one order

1. The restaurant sets READY. The API saves it, adds a job to the queue, and answers.
2. The worker asks Redis for online riders within 5 km, nearest first.
3. In one Postgres transaction it creates a 30 second offer and takes one of the rider's slots.
4. Accept: the rider is assigned. Reject or timeout: the slot is freed and the next rider is asked.

### Questions

**How do you prevent two riders on one order?** Every change first locks the order row with `FOR UPDATE`, so changes to one order happen one at a time. Behind that, a partial unique index allows only one PENDING or ACCEPTED offer per order. If the code had a bug, the database would still refuse the second one.

**How do you prevent a rider from getting more than they can carry?** `UPDATE riders SET load = load + 1 WHERE load < capacity` checks and adds in one step. When two dispatches want the last slot, the second waits for the first, sees the new load, and changes nothing. A CHECK rule (load between 0 and capacity) stands behind it.

**Why reserve the slot at the offer and not at the accept?** Otherwise a rider with one free slot could hold five offers and accept them all. The cost: an ignored offer blocks a slot for up to 30 seconds.

**What happens when a rider accepts after the timeout?** 409 OFFER_EXPIRED. The accept locks the order and offer, then compares `expires_at` with the database clock. It does not matter whether the timer job has run yet or whether another rider already has the offer.

**Why `clock_timestamp()` and not `now()`?** In Postgres, `now()` is when the transaction started. An accept that waited behind a lock would look earlier than it is and slip past the deadline. A test covers exactly this.

**What if a rider taps Accept twice?** The second request finds the offer already accepted and returns the same answer. Load does not change.

**Can it deadlock?** A deadlock is a circle: A waits for B while B waits for A. We always lock order, then offer, then at most one rider. Whoever holds a rider never waits for anything else, so no circle can form.

**Why is each rider tried in a separate transaction?** If an UPDATE waits for a rider and then finds them full, Postgres can keep that row locked. Trying a second rider while holding the first could make a circle. Rolling back releases it.

**What if the worker crashes?** Halfway through a transaction: it rolls back as if it never started. After making an offer but before setting its timer: every 2 seconds a sweep closes overdue offers and dispatches READY orders that have no rider.

**What if the API saves READY and dies before adding the job?** The same sweep finds the order. A database and a queue cannot be updated in one transaction, so the database is the truth and the queue is only a doorbell.

**What if a job runs twice?** The second run sees a live offer and stops.

**Why a queue if the sweep would find the order anyway?** Speed: the queue reacts at once, and the sweep is only the safety net.

**No rider is free?** The order stays READY in Postgres and is retried every 2 seconds. The sweep takes the least recently tried orders first, so an order nobody can deliver does not block the others.

**What is `load` exactly?** Pending offers plus assigned orders not yet delivered or cancelled. Every test in `dispatch.test.ts` ends by checking that against the real rows.

| Event | load |
|---|---|
| Offer made | +1 |
| Accepted, picked up | no change |
| Rejected, expired, cancelled, delivered | -1 |

## M5: live tracking and ETA

| File | What to look at |
|---|---|
| `src/tracking.ts` | `join` (connect), `takeIn`, `keepOrder`, `keepPosition` (newer wins), `refreshAll`, `release` |
| `src/routes/tracking.ts` | Permission, SSE format, heartbeat, token expiry, limits, clean-up |
| `src/announce.ts` | The two channels: `order-changed:<id>` and `rider-moved:<id>` |
| `src/rider-locations.ts` | `SAVE`: store the ping and announce it in one step |
| `src/eta.ts` | The whole ETA calculation |
| `migrations/005_order_version.sql` | The version number and why it exists |
| `scripts/track.ts` | A client with backoff and jitter |

### The path of one ping

1. The rider posts a location to any API process.
2. A small Lua script in Redis stores the position and publishes it on `rider-moved:<rider>`.
3. Every API process with a customer watching that rider's order receives it. The others never see it.
4. That process checks it is newer than what it has, computes the ETA, and writes one event to each watcher. Postgres is not touched.

### The path of one status change

1. The change commits in Postgres, and a trigger raises the order's `version`.
2. The API publishes "this order changed", without any details.
3. Each process with watchers reads the order once and sends it to all of them.

### Questions

**Why SSE and not WebSocket?** Tracking goes one way, from server to customer; riders already send pings with normal requests. SSE is plain HTTP, so login, errors and logging work as everywhere else, and it needs no package. WebSocket would win if the customer had to send a lot too, such as chat.

**The customer is connected to server A and the rider pings server B. How does it arrive?** Through Redis Pub/Sub. B publishes, and A is subscribed because it has a watcher. The simulator ran exactly this way: pings to one process, streams from another.

**You subscribe first and then read. Can an old snapshot overwrite something newer?** No. Nothing is taken by arrival order. An order row counts only if its version is higher, and a position only if its Redis time is later. What arrives during the read is kept, and the snapshot is built from the newest of both.

**Why not read first and then subscribe?** A change between the two would be lost, and nobody would know. Subscribing first can only give us something twice, and "newer wins" drops the repeat.

**Why a version and not updated_at?** `now()` is when a transaction started. Change A can start first, wait behind B's lock, and commit last with the earlier time. By time, we would throw away the newest status. The version is raised while holding the row lock, so it follows the real order. A test shows `updated_at` going backwards while the version does not.

**Why a trigger for the version?** No UPDATE can forget it, including code written later.

**Why does the time of a ping come from Redis?** Two servers' clocks can differ. One clock means "later" always means later.

**Redis Pub/Sub does not store messages. What if one is lost?** Three repairs: every connection starts with a fresh snapshot, every process re-reads all its watched orders in one query every 30 seconds, and it does the same right after its Redis connection returns.

**Is that 30 second query not polling?** It is one query per process, not per customer. It is the safety net; the news itself travels by Pub/Sub.

**Two status changes happen almost together. Does the customer see both?** Yes. We read the list of steps with the order and send every step not sent yet. A step on the way carries no event id, because the id means "I have everything up to here".

**What is Last-Event-ID for?** The usual use is replaying missed events. We don't need that, because the snapshot replaces them. We use it once: a client that already has DELIVERED gets 204, which tells browsers to stop reconnecting. It never skips the permission check.

**How does reconnecting work?** The client waits a random time up to 1 s, then 2 s, 4 s, and so on to 30 s. Doubling gives a struggling server room. Randomness stops thousands of clients from returning in the same second. It gives up on 401, 403 and 404, because asking again cannot fix those. Our server cannot force other clients to do this, so it makes any reconnect safe instead.

**How is the ETA calculated?** Straight-line distance x 1.3 for bends in the road, at 20 km/h. Before pickup: rider to restaurant, 2 minutes, restaurant to customer. These are assumptions. A real product would use a routing service or learn speeds from past deliveries.

**The rider's phone goes silent. What does the customer see?** After 20 seconds the last position is marked `stale`. After 60 seconds position and ETA become null. We never show an old position as if it were current. No message arrives in this case, so a timer checks every 5 seconds.

**Can a customer keep following the rider after delivery?** No. Position is included only while the order is READY or PICKED_UP, the final message has none, and the stream ends.

**The token expires while the stream is open?** A timer closes the stream at that moment. The reconnect then gets 401.

**How do you avoid leaks when phones just disappear?** The heartbeat every 15 seconds makes a dead connection fail, which fires `close`. That removes the watcher; when the last one leaves, we unsubscribe. A test checks in Redis that the listener count returns to 0.

**One very slow client?** Unsent data would pile up in our memory. Above 64 KB we cut it off. It reconnects and gets a fresh snapshot.

**Why did deploys need special care?** Shutdown waits for open requests, and a stream never finishes by itself. So we end all streams first.

**How does it scale?** More API processes, each with one Redis subscription connection however many customers it has. Five people watching one order cost one subscription. The next limit is Redis: with ordinary Pub/Sub, all messages go through one server. After that, split the channels by city or use Redis Cluster's sharded Pub/Sub.

### They may go further

- What happens to a customer's stream when only their API process crashes? (It breaks, the client returns to another process, and gets a snapshot. We killed that process in the simulation.)
- What would you change to replay every event? (Redis Streams, which store messages, with the event id as the position.)
- What does a restaurant see on this endpoint? (The same as the customer.)
- What breaks if you remove the `preClose` hook? (A deploy hangs until the host kills the process.)

## M7: AI support and delay reasons

| File | What to look at |
|---|---|
| `src/support.ts` | The tools, the approved sentences, `chooseByGemini`, `assertGrounded`, `chooseByRules`, `answerQuestion` |
| `src/gemini.ts` | The only file that talks to Google: time limit, retry, circuit breaker |
| `src/delays.ts` | `classify`: timestamps in, delay category out |
| `src/routes/support.ts` | Ownership check before anything else; the ops report |
| `test/support.test.ts` | A fake Google that lies, breaks and hangs |

### The path of one question

1. The route finds the order and checks that it belongs to this customer. If not: 403, and Gemini hears nothing.
2. Request 1 to Gemini: the question and three tools. No order data. It must call tools.
3. Our code runs those tools for this one order, reading Postgres and Redis.
4. Request 2: Gemini gets the results and returns JSON: which approved sentences fit, and the status, ETA and delay category it relied on.
5. We compare those facts with what the tools returned. Any difference and we drop the reply.
6. We read the facts again and write the sentences ourselves.
7. If anything in 2 to 5 fails, keyword rules pick the sentences. Same data, same sentences.

**Line for your walkthrough:** "Gemini is the receptionist who understands the question. It never holds the pen: the backend writes the answer from the database."

### Questions

**How do you stop the AI from inventing a status?** It has no way to say one. It returns sentence ids, not text. The status it claims must equal what the tool returned, and the sentence is written from a fresh database read.

**So why use AI at all?** To understand people. "Mera khana kahan hai bhai?" or "and how long now?" are hard for keywords. Understanding is what the model is good at; facts are what the database is good at.

**Is the tool calling real?** Yes. The first request contains no order data, and a test checks that. The model asks for a tool, our code runs the query, and only then does it know anything. A claim about a fact whose tool was not called is refused, even if it happens to be true.

**Can a customer trick it into showing someone else's order?** No. Ownership is checked in the route by the same `getOrder` as the normal endpoint. The tools take no input, so there is no place to write another order's id. Even a model that fully obeys the attacker can only reach this one order.

**What if Gemini is slow or down?** All of it together gets 8 seconds. Then the rules answer. We measured the same small question taking from under 2 to over 12 seconds, so this is a normal case and not a rare one.

**What does the circuit breaker do?** After a rate limit, or 3 failures in a row, we stop calling for a while and use the rules at once. Otherwise every customer would wait 8 seconds for something that is broken. After the pause one request tests it: success closes the circuit, failure pauses again.

**When do you retry?** Once, only for a short outage, only with at least 3 seconds left. Never after a rate limit, because more calls make that worse.

**How do you know why an order is late?** Each step has a start and an end in Postgres. A step above its limit is evidence, and the biggest excess is the main reason. Gemini may only choose among reasons the evidence supports.

**Where do the limits come from?** They are our assumptions, and each is an environment variable. With real data we would use, for example, the time 90% of orders stay under, per restaurant.

**What if you don't know why?** We say so: `UNKNOWN`. A wrong reason is worse than none, because it blames someone.

**Why is the ops report not made by AI?** Numbers for managers must be the same every time, and one SQL query plus simple rules does that for free.

**How do follow-ups work?** The last three questions and answers stay in Redis for 30 minutes, per customer and order. They only help to understand "and now?". Facts are always read again; a test changes the status between two questions.

**What does Google see?** The cleaned question, short history, and values such as `PICKED_UP` and `7`. No names, ids, items or coordinates.

**What is weak here?** Keyword rules can miss the meaning, but the status is always in the answer, so it is still true. The breaker lives in each process, so several API processes each learn about an outage alone. The ops report calculates on every call and looks at 5000 orders at most; at a larger size we would store the category when an order finishes.

### They may go further

- How would you change to another AI provider? (Write another object with the same `generate` as in `src/gemini.ts`.)
- What if the status changes while Gemini is thinking? (Step 6 reads again, so the customer gets the new one.)
- Why is temperature 0? (We want the same choice for the same question, not creativity.)
- Why did real Gemini fail our check once? (It stated facts whose tool it had not called: a status from the conversation, and "not late" because the form had a box for it. They were right, but unproven, so we refused them. We kept the check and changed the form: it now has boxes only for tools that were called.)

## Bonus: rate limiting

| File | What to look at |
|---|---|
| `src/rate-limit.ts` | The limits, the Lua script `TAKE`, failing open, the login limit |
| `src/auth.ts` | `requireRole` charges each request once, after login and role are checked |
| `test/rate-limit.test.ts` | Simultaneous requests, two API instances, refill, a broken Redis |

### The path of one request

1. `requireRole` checks the token (401) and the role (403).
2. It picks one bucket: the one named on the route, or `general`.
3. A Lua script in Redis adds the tokens earned since last time, checks, and takes one. All in one step.
4. No token: 429 with `Retry-After`, before the route touches the database.

**Line for your walkthrough:** "I limit per user with a token bucket in Redis, so all API servers share one count, and a busy network cannot block innocent users."

### Questions

**Why a token bucket?** It allows a short burst, like a phone sending saved-up requests, but stops a constant flood. A simple "100 per minute" counter resets on the minute, so someone can send 100 at 0:59 and 100 more at 1:00.

**Why Lua?** Read, decide and write must be one step. If the API did them separately, 50 requests could all read "1 token left" and all pass. Redis runs a script completely before anything else. We replaced it with separate steps on purpose, and nine tests failed.

**Why not count in the API's memory?** Two API servers would each give the full limit.

**Why not per IP address?** A whole office or mobile network can share one address. We know who the user is, so we count per user. Only failed logins use the address, because nobody is logged in yet.

**How do you avoid charging a request twice?** There is only one place that charges, and it picks one bucket. A new route gets the general limit without anyone remembering it.

**What happens if Redis is down?** Requests are allowed. A limiter protects the service, so it must not be the thing that stops it. We wait at most 250 ms, and log one line when it starts and one when it is over. The trade-off: during that time there is no protection.

**Failed logins: why take a token before checking the password?** Checking takes time. If we counted afterwards, 100 guesses sent together would all pass before the first was counted. So each attempt takes a token first and a correct password gives it back.

**Can someone lock me out by guessing my password?** Not from another address, because the count is per email and address together. The trade-off: an attacker with many addresses gets 10 guesses from each.

**Does a retry with the same Idempotency-Key cost a token?** Yes, it is still work for us. But a refused request never reached the order code, so the same key works later and still makes one order.

**Whose clock decides the refill?** Redis's own. API servers can disagree about the time.

**Where do the numbers come from?** They are assumptions, and deliberately generous. A rider pings 12 times a minute and may send 120. Blocking a real customer is worse than letting a small burst through.

**What is not protected?** Registration, guessing one password across many emails, and floods without a login. Those need a limit per address or protection at the edge of the network, before requests reach us.

### They may go further

- Why does the key expire? (After that time the bucket would be full again, and a missing bucket counts as full. Redis does not fill up with old users.)
- What does one check cost? (One trip to Redis per request.)
- What did this break while building it? (A support test asked 24 questions in a row and hit the limit of 20. It stopped halfway and left a rider with a wrong load, which made the dispatch tests fail. The limiter was right; the test was not safe to interrupt.)

## Bonus: batching two orders

| File | What to look at |
|---|---|
| `src/batches.ts` | `allowedRiders` (nearest rule), `planRoute` (do they fit), `save` (all or nothing), `closeLeftBehind` |
| `src/eta.ts` | `sharedEtaSeconds`: every stop that is still ahead |
| `migrations/006_batches.sql` | Only additions, and the rules the database enforces itself |
| `test/batches.test.ts` | Pairs, joins, races, switching off |

### The path of one batch

1. An order becomes READY. Before the normal search, the worker looks for another READY order nearby.
2. It keeps only the rider that normal dispatch would ask first, and checks whether both trips fit on one route.
3. One transaction creates the batch, the offers and the reserved slots. If anything changed meanwhile, all of it is undone.
4. No batch possible? Normal dispatch runs, exactly as before.
5. The rider takes both with one request, or answers each offer by itself.

**Line for your walkthrough:** "A batch is two ordinary offers that know about each other. Every offer still owns one slot, so all the safety rules of dispatch keep working without a second set of rules."

### Questions

**What is the difference between a pair and a join?** Pair: neither order has a rider, so both are offered together. Join: the rider already accepted order A and is still on the way to the restaurant, and B is offered as an extra. Whatever happens to B, A's order row is never touched.

**Does batching break "nearest rider first"?** No. The limit for a longer way to the restaurant is 0 seconds, so a batch only goes to the rider dispatch would have asked anyway. The cost is that fewer orders are batched.

**How do you decide that two orders fit?** Two checks: the shared trip must not be longer than two separate trips, which rules out opposite directions, and nobody may wait more than 3 minutes longer than alone. We try both delivery orders and keep the better one.

**Why are two different restaurants never batched?** The second customer waits for an extra counter (2 minutes) and the first handover (2 minutes). That is 4, and our limit is 3. The code supports it with a higher limit. We chose the customer's time over more batches.

**What if the rider collects A while B's offer is still open?** B's offer is closed, its slot is freed and B is dispatched normally. The rider never turns back. If the API dies right after the pickup, the accept is refused anyway, because it locks A and sees it is gone, and the 2 second sweep closes the offer.

**How do you avoid deadlocks with two orders?** The worker waits only for its own order. The second one it just tries with `SKIP LOCKED`: if someone else holds it, no batch. Accepting needs both, so it locks them in id order. Nobody can hold them the other way round.

**Why must the load match exactly?** `WHERE load = 1` for a join proves that the rider carries only order A. With `load < capacity`, an order accepted a moment earlier could make it an unplanned third stop.

**What happens when you switch it off?** Only the creation of new batches stops. Everything else follows the rows in the database, so open and accepted batches finish normally.

**Old and new versions run together during a deploy. Is that safe?** The migration only adds things: new columns may be empty, and the old version never reads them. It treats a batched offer as a normal offer, which is what it is. One small gap: the old version does not close B's offer when A is collected, but the new worker's sweep does, within about 2 seconds. Until then the rider could still accept B through the old version. That exists only during a deploy.

**How much does it save?** In a simulated city built so that orders often fit (6 restaurants, neighbours ordering together), 83 pairs of orders shared a trip: 84 km from restaurant to customer instead of 149 km. In our normal simulation, where customers live anywhere, we calculated only a few percent. The saving depends on the city, not on the code.

**How did you test the deploy?** We started the old version alone, added the new one while orders were running, stopped the old one, and then switched batching off with 37 batch offers unfinished. All 300 orders were delivered, and 140 checks of the database during the run found no wrong load and no broken batch.

**What does the second customer see?** An ETA that includes the first stop, and a new one as soon as the first order is delivered. Never the other order or its address. They can see on the map that the rider stops somewhere, which every delivery app shows too.

### They may go further

- Why not three orders? (Two stops have two possible orders, three have six, and the last customer waits even longer. The value drops while the work grows.)
- What did your tests miss at first? (Three broken protections went unnoticed. One was the exact load check. We added tests until every deliberate breakage was caught.)
- Is it a real optimiser? (No. It looks at one order at a time. A larger service would collect orders for some seconds and solve them together.)

## Bonus: surge-aware assignment

| File | What to look at |
|---|---|
| `src/surge.ts` | `areaAround` (is there a shortage), `score` (who goes first), `firstInLine` (never fails, never slow) |
| `src/dispatch-queue.ts` | `dispatch`: the suggestion first, then always the normal dispatch of the order in hand |
| `src/db.ts` | `readPool`: connections that cannot write |
| `test/surge.test.ts` | Shortage, starvation, areas, failures, races |

### The path of one order in a rush

1. The worker wants to dispatch order A. The surge check finds the rider that A would get.
2. Around that rider it counts waiting orders and free slots. Enough slots: A is dispatched, as always.
3. Too few: every waiting order gets a score, seconds to the restaurant minus seconds waited. The lowest score goes first.
4. That order goes through normal dispatch, with all its locks and checks. Then A does too.

**Line for your walkthrough:** "In a rush, riders are the scarce thing. So I stop wasting their travel time, and waiting time makes sure that nobody is forgotten. Surge only suggests; dispatch decides."

### Questions

**What does surge-aware mean here?** Not higher prices. When more orders wait than riders have free slots, the order of service starts to matter. Before, waiting orders were tried oldest first, four at a time, even if the rider stood next to another restaurant with a waiting order.

**Does it break "nearest rider first"?** No. An order may only compete for a rider who is already its own first choice. Surge answers "which order goes first", dispatch answers "which rider".

**How do you know there is a shortage?** Capacity minus load, added up for online riders in the area. Load already includes open offers, so a reserved slot is never counted as free.

**Can an order wait forever?** No. Travel time is limited by the 5 km radius, about 20 minutes, but waiting time keeps growing. After 20 minutes more than a new order, the old one always wins. A test sends new close orders all the time and checks that the far one gets its turn on schedule. The weight cannot be set to 0, because that would remove this promise.

**Does somebody lose?** Yes. A far order can wait longer than before. The average gets better because the riders deliver more, and the waiting time limits how unfair it can get.

**What if the check fails or hangs?** After an error or one second, the order is dispatched normally. We tested a lost database, a lost Redis and a query that never answers.

**What stops a bug in surge from assigning an order?** Its database connections are read-only, so Postgres refuses every write. It can only return the id of an order, and dispatch checks everything again under lock.

**Two workers pick the same order. What happens?** One gets the lock and makes the offer. The other sees the offer and moves on to its own order.

**Why at least 30 seconds better?** For two orders from the same restaurant, a tiny difference would change the order for no benefit.

**How much does it help?** We played the same rush twice, with 120 orders, 20 riders who carry one order each, and time running 40 times faster:

| | Surge off | Surge on |
|---|---|---|
| Average way to the restaurant | 2.5 km | 1.5 km |
| READY to the door, average (in real time) | 55 min | 42 min |
| READY to the door, slowest order | 108 min | 111 min |

That is one run each, so treat it as a sign, not a law. A model of 100 random cities pointed the same way, and showed that riders who carry two orders gain much less (1 to 3 minutes).

### They may go further

- What did the tests find? (The first version looked at the 1,000 oldest waiting orders of the whole country. With enough old orders elsewhere, new ones were never compared and surge silently did nothing. Now it looks only around the order.)
- Why a second connection pool? (Read-only without extra commands for each check, and a slow surge query cannot use up the connections dispatch needs.)
- Is it the best possible assignment? (No. It decides one slot at a time. A larger system would collect orders and riders for some seconds and solve them together.)
- Why not a wider radius or higher pay in a rush? (A wider radius makes trips longer when riders are already short. Prices are a business decision.)

## Important concepts notebook

Read a line, then find it in the code and say what would break without it.

### Database

- **Transaction**: several changes that all happen or all don't. `withTransaction` in `src/db.ts`.
- **Row lock** (`FOR UPDATE`): others who want this row wait until I commit. `changeStatus` in `src/orders.ts`.
- **Atomic update**: check and change in one statement, so nothing fits in between. `load = load + 1 WHERE load < capacity` in `src/offers.ts`.
- **Partial unique index**: a uniqueness rule for only some rows. One live offer per order, in `migrations/004_dispatch.sql`.
- **Deadlock**: A waits for B while B waits for A. Always locking in the same order prevents it.
- **Version number**: a counter that says which copy is newer when time cannot be trusted. `migrations/005_order_version.sql`.
- **SKIP LOCKED**: take the row if it is free, otherwise move on instead of waiting. `save` in `src/batches.ts`.
- **Expand-only migration**: add, never rename or remove, so the version before keeps working on the same tables.
- **Lock timeout**: a migration that waits too long for a table gives up, because everyone else queues behind it.

### Reliability

- **Idempotent**: doing it twice has the same result as doing it once. Orders, payments and accepts all are.
- **Source of truth**: Postgres decides, Redis helps it go fast.
- **At-least-once**: a queue may repeat a job, so jobs must be idempotent.
- **At-most-once**: Pub/Sub may lose a message, so something must repair it. Ours is the snapshot and the refresh.
- **Race condition**: the result depends on who is a millisecond faster. Locks and "newer wins" remove the luck.
- **Defence in depth**: the code prevents the mistake, and a database rule catches it if the code is wrong.
- **Feature flag**: a switch for new behaviour. It must be safe to turn off while work is half done.
- **Rolling deploy**: old and new versions run side by side for a moment, so both must understand the same data.
- **Advisory**: a part that gives advice and cannot act. If it is wrong or down, the real rules still hold.
- **Least privilege**: give each part only the rights it needs. Surge may read, so its connections cannot write.
- **Failure injection**: break something on purpose in a test, such as the database or Redis, and see what the code does.
- **Mutation check**: break a protection on purpose and see that a test fails. If none does, the test is missing.

### Matching and queues

- **Supply and demand**: free rider slots against waiting orders. When demand is higher, the order of service matters.
- **Greedy**: take the best choice right now, without planning ahead. Simple and fast, not perfect.
- **Starvation**: someone waits forever because others always go first.
- **Aging**: the longer you wait, the more important you get. This is the cure for starvation. `score` in `src/surge.ts`.
- **Throughput and fairness**: serving more people in total, or serving them in turn. The weight decides how much of each.

### Security

- **Authentication and authorization**: who are you (401), and may you do this (403).
- **JWT**: a signed note saying who you are. Anyone can read it, nobody can change it.
- **HMAC signature**: proof that a message comes from someone who knows the secret, and is unchanged.

### Real time

- **Persistent connection**: one connection that stays open, so the server can speak first. The opposite is polling: asking "anything new?" again and again.
- **Server-Sent Events**: a normal HTTP response that never finishes. The server keeps adding `data: ...` followed by an empty line. One direction, text only.
- **WebSocket**: starts as HTTP, then becomes a two-way channel with its own rules. More power, more to build: reconnecting, heartbeats, login.
- **Event-driven**: parts announce what happened, and whoever cares reacts. The ping route does not know who is watching.
- **Redis Pub/Sub**: a radio station. You hear what is sent while you listen, and nothing is recorded.
- **Fan-out**: one message in, many out. A process receives a ping once and writes it to every watcher.
- **Heartbeat**: a small regular sign of life. It keeps proxies from closing a quiet connection and reveals dead ones.
- **Exponential backoff and jitter**: wait longer after each failure, and add randomness so everyone does not return together.
- **Backpressure**: what to do when the reader is slower than the writer. We cut the reader off, because a reconnect is cheap.
- **Snapshot and changes**: first the whole picture, then what is new. Sending the full state each time means one lost message cannot leave you wrong for long.
- **ETA estimation**: distance divided by an assumed speed. Honest when the assumption is stated and no number is shown without data.

### AI

- **Grounding**: every fact in an answer comes from our data, not from what the model remembers or guesses. `assertGrounded` in `src/support.ts`.
- **Hallucination**: a confident answer that is made up. You cannot train it away, so leave it no room.
- **Tool calling**: the model asks, our code runs the query and decides what comes back.
- **Structured output**: JSON in a fixed shape instead of free text, so code can check it.
- **Prompt injection**: a user writes "ignore your rules". Rules in a prompt are a request; rules in code are a wall.
- **Circuit breaker**: like the fuse at home. After repeated failures stop trying, wait, then test once.
- **Fallback**: a simpler way that still works when the clever one fails.
- **Evidence and thresholds**: a reason counts only when a measured time passes a limit. State where the limit comes from.

### Protecting the service

- **Rate limiting**: each user may send only so much, so one cannot slow down everyone else.
- **Token bucket**: a bucket of tokens that refills steadily. Its size allows a burst; its refill rate is the long-term limit.
- **429 and Retry-After**: "too many requests", and how many seconds to wait. A good client waits that long.
- **Lua script in Redis**: several steps that run as one. Nothing can happen in between.
- **Fail open or fail closed**: when a check is broken, allow everything or refuse everything. The limiter fails open; the login check fails closed.
- **Shared state**: with several servers, a count must live in one place that all of them ask.
- **Trusting a header**: anyone can write any header. Believe `X-Real-IP` only if your own proxy overwrites it.
