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

### Concepts to learn from this module

- **Row lock** (`FOR UPDATE`): others who want this row wait until I commit.
- **Atomic update**: check and change in one statement, so nothing fits in between.
- **Partial unique index**: a uniqueness rule for only some rows, here only live offers.
- **Defence in depth**: the code prevents the mistake, and a database rule catches it if the code is wrong.
- **Idempotent**: doing it twice has the same result as doing it once.
- **At-least-once delivery**: a queue may repeat a job, so jobs must be idempotent.
- **Source of truth**: Postgres decides, Redis helps it go fast.
- **Mutation check**: break a protection on purpose and see that a test fails. We did this for six protections.
