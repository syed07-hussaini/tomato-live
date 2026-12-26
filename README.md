# Tomato Live

Order dispatch and live tracking backend: Node + TypeScript, Fastify, Postgres, Redis.

Live: https://tomato-live-production-b4499c05.up.railway.app ([docs](https://tomato-live-production-b4499c05.up.railway.app/docs), [health](https://tomato-live-production-b4499c05.up.railway.app/health))

**Every mandatory part and all three bonus features work on the live link.**

## Feature status

| Requirement | Status |
|---|---|
| M1 Login, roles, validation, one error format | Works |
| M2 Order state machine, idempotent orders | Works |
| M3 Rider locations, offline after 60 seconds | Works |
| M4 Dispatch with 30 second offers | Works |
| M5 Live tracking (SSE) with ETA | Works |
| M6 Signed payment webhook | Works |
| M7 AI support and delay reasons | Works; keyword rules answer when Gemini fails |
| G1 Tests for dispatch races | Done, in `test/` |
| G2 Simulator | Done, `npm run simulate` |
| Bonus: [batching](#batching), [surge-aware assignment](#surge), [rate limits](#rate-limits) | Work |

Not built: a frontend, restaurant menus, and sending refunds. "Known limit" notes below say what each part does not do.

## Test logins

For the live link. These passwords are public on purpose.

| Role | Email | Password |
|---|---|---|
| Customer | `customer@tomato.example.com` | `TomatoTest2026` |
| Restaurant | `restaurant@tomato.example.com` | `TomatoTest2026` |
| Rider | `rider@tomato.example.com` | `TomatoTest2026` |

1. In the [docs](https://tomato-live-production-b4499c05.up.railway.app/docs), run `POST /api/auth/login`.
2. Copy `token` from the answer, click **Authorize** and paste it.

`POST /api/eval/actors` creates as many fresh riders, restaurants and customers as you want, each with a token. Nobody can register as admin: an admin is created at start from `ADMIN_EMAIL` and `ADMIN_PASSWORD`, and its login is not published.

`npm run test-logins -- [url]` creates the same three accounts on another server.

## Run it locally

Needs Node 24+ and Docker.

```sh
npm install
cp .env.example .env   # then set JWT_SECRET, as described in the file
docker compose up -d --wait
npm run migrate
npm run api      # terminal 1, http://localhost:4000/docs
npm run worker   # terminal 2
```

Checks: `npm run typecheck` and `npm test` (tests use the real Postgres and Redis).

## Layout

One Docker image runs as two processes. [ARCHITECTURE.md](ARCHITECTURE.md) shows how they work together.

| File | Job |
|---|---|
| `src/api.ts` | Starts the HTTP API; applies database migrations first |
| `src/worker.ts` | Background process: finds riders for orders, expires offers, marks silent riders offline |
| `src/app.ts` | Routes, validation, error format, OpenAPI docs |
| `src/auth.ts` | Password hashing, tokens, `requireRole` |
| `src/rate-limit.ts` | Token buckets in Redis: how many requests a user may send |
| `src/order-state.ts` | The table of legal status moves |
| `src/orders.ts` | Create, read and move orders |
| `src/offers.ts` | Dispatch rules: offer, accept, reject, expire, and each rider's load |
| `src/batches.ts` | Two orders for one rider on one route: which fit, and making, taking and closing a batch |
| `src/surge.ts` | In a rush: which waiting order goes first. Suggests only, never writes |
| `src/dispatch-queue.ts` | Queue, worker and recovery sweep around those rules |
| `src/rider-locations.ts` | Rider positions in Redis: save and announce, nearest, offline sweep |
| `src/tracking.ts` | Follows orders for everyone connected to this process |
| `src/announce.ts` | Redis channels that carry news between processes |
| `src/eta.ts` | Distance and arrival estimate |
| `src/webhook-signature.ts` | Signs and verifies payment messages |
| `src/payments.ts` | Applies a verified payment once |
| `src/support.ts` | Support answers: tools, approved sentences, checks, and rules when Gemini fails |
| `src/gemini.ts` | The only file that talks to Google: time limit, retry, circuit breaker |
| `src/delays.ts` | Why an order is late, and the ops report |
| `src/routes/` | HTTP routes and their schemas |
| `src/landing.html` | The page at `/`: links and live status from `/health` |
| `src/db.ts` | Postgres pool and `withTransaction` |
| `src/redis.ts` | Redis connection |
| `src/health.ts` | Health check and worker heartbeat |
| `migrations/` | Plain SQL, applied once each in name order |

Every error has the shape `{ "error": { "code", "message", "details"? } }`.

## Orders

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. The customer can cancel until ACCEPTED, the restaurant until READY, an admin until PICKED_UP. An order can be ACCEPTED only after payment. Cancelling a paid order marks it `REFUND_DUE`.

`POST /api/orders` needs an `Idempotency-Key` header: first request 201, repeat 200 with the same order, same key with a different body 422.

Known limit: there is no menu, so item prices come from the client. A real shop would look prices up on the server.

## Payments

`POST /api/payments/webhook` accepts `payment.succeeded` events signed with `PAYMENT_WEBHOOK_SECRET`. A missing, wrong or older than 5 minutes signature gets 401. A repeated event id gets 200 and changes nothing. The amount must equal the order total (rupees).

Payment does not accept the order by itself: it allows the restaurant to accept it. Paying a cancelled order marks it `REFUND_DUE`; actually sending refunds is out of scope.

To play the provider locally: `npm run pay -- <order id> <amount>`.

## Rider locations

`POST /api/riders/:id/location` with `{"lat", "lng"}`, every 5 seconds. Positions live only in Redis: a geo index for "nearest rider" and a last-seen time per rider. After 60 seconds of silence a rider is offline until the next ping. Test riders from `/api/eval/actors` start online near the requested point.

Measured on one laptop, API and load generator together: about 1,900 pings per second. 100 riders send 20.

## Dispatch

When an order becomes READY the API adds a job to a Redis queue and answers. The worker then offers the order to the nearest online rider with a free slot within `DISPATCH_RADIUS_METERS` (default 5000).

| Request | Meaning |
|---|---|
| `GET /api/riders/:id/offers` | Offers waiting for this rider |
| `POST /api/riders/:id/offers/:offerId/accept` | Take the order. Works for 30 seconds, then 409 `OFFER_EXPIRED`. Safe to repeat |
| `POST /api/riders/:id/offers/:offerId/reject` | Refuse it. The next rider is asked, and this one is not asked about this order for 60 seconds |

- Accepting sets `rider_id`; the order stays READY until the rider reports PICKED_UP.
- An offer reserves one of the rider's slots, so accepting in time always has room.
- Riders asked least often about an order come first, then the nearest.
- With no rider available the order stays READY and is retried every 2 seconds.
- Postgres decides everything; the queue only wakes the worker. The same 2 second sweep repairs whatever a crash or a lost job left undone.

`npm run simulate -- [url] [orders] [riders] [seconds]` plays a busy city through the public API, with every customer following their order live. It counts double assignments, riders over capacity and tracking mistakes. It needs `EVAL_HOOKS=true` and the server's `PAYMENT_WEBHOOK_SECRET`.

## Batching

When two orders fit on one route, one rider gets an offer for both. Each is still a normal offer with its own slot, so the dispatch endpoints above work unchanged and answer one order at a time.

| Request | Meaning |
|---|---|
| `GET /api/riders/:id/batches` | Batches with an offer waiting for this rider, orders listed in delivery order |
| `POST /api/riders/:id/batches/:batchId/accept` | Take every order of the batch, or none (409 `BATCH_NOT_AVAILABLE`). Safe to repeat |

- **Pair:** both orders wait for a rider. **Join:** the rider has accepted the first order and not collected it, and carries nothing else.
- The orders fit if the shared trip is not longer than two separate trips and no customer waits more than `BATCH_MAX_DELAY_MINUTES` (3) longer than alone.
- **The nearest rider still comes first.** With `BATCH_MAX_EXTRA_PICKUP_SECONDS=0` a batch only ever goes to the rider normal dispatch would ask first.
- If the rider collects the first order before answering, the second offer is closed and that order is dispatched normally.
- `BATCHING=false` on the worker stops new batches. Existing ones finish normally.
- Known limit: with 3 minutes, two different restaurants never fit, because the extra counter and the first handover already take 4. The limits are our assumptions; see `.env.example`.

`BATCHES=true npm run simulate` plays a city where orders often fit together.

## Surge

A shortage is when more orders wait around a rider than there are free slots in the area. Slots reserved by open offers are not free. Then the worker chooses which order goes first:

**score = seconds to the restaurant − seconds the order has waited.** The lowest goes first.

- Close restaurants win at first, so riders waste less time travelling. Waiting time makes sure nobody waits forever: an order that has waited longer than the longest possible trip (about 20 minutes) goes before every new one.
- **It never chooses the rider.** An order competes only for the rider that normal dispatch would give it, and normal dispatch makes the offer.
- Another order goes first only if it is at least 30 seconds better. Without a shortage nothing changes.
- If the check fails or takes longer than a second, dispatch continues without it. `SURGE=false` on the worker switches it off.
- `GET /api/ops/surge` (admins only) shows waiting orders and free slots per restaurant area. It contains nothing about customers or riders.
- `SURGE_WAIT_WEIGHT` (1) is our assumption: how many seconds of travel one second of waiting is worth.

`RUSH=true npm run simulate` plays a dinner rush. Start the worker with `SURGE_WAIT_WEIGHT=40` for it, because the simulation runs 40 times faster than real life.

## Live tracking

`GET /api/orders/:id/track` is a Server-Sent Events stream for the order's customer, restaurant, rider, or an admin. Send the token in the `Authorization` header.

```sh
curl -N -H "Authorization: Bearer <token>" <url>/api/orders/<order id>/track
npm run track -- <order id> <token> [url]   # reconnects by itself
```

Every event's `data` is the full current state:

```json
{ "type": "location", "order_id": "...", "status": "PICKED_UP", "rider_id": "...",
  "rider_location": { "lat": 12.97, "lng": 77.59, "updated_at": "...", "stale": false },
  "eta_seconds": 234, "eta_at": "...", "sent_at": "..." }
```

- `type` is `snapshot` (always first), `status` or `location`. The stream ends after DELIVERED or CANCELLED, or when the token expires.
- `rider_location` and `eta_seconds` are null until a rider accepts, and when the rider has been silent for 60 seconds. `stale` means no ping for 20 seconds.
- After a disconnect, connect again: the first event is a fresh snapshot, so nothing needs replaying. A client that already has the final state (`Last-Event-ID`) gets 204.
- A `: keep-alive` comment comes every 15 seconds. The host ends any request after 15 minutes, so clients must reconnect.
- One user can hold 50 streams per API process.

**ETA** = straight-line distance x 1.3 at 20 km/h. Before pickup it covers rider to restaurant, 2 minutes at the counter, and restaurant to customer. Known limits: 1.3 and 20 km/h are assumptions, there is no traffic data, and only orders in the same [batch](#batching) count each other's stops.

Browsers' `EventSource` cannot send an `Authorization` header. Use `fetch` and read the stream, as `scripts/track.ts` does. Tokens in the URL are not supported because URLs end up in logs.

## AI support

```sh
curl -X POST <url>/api/support/ask -H "Authorization: Bearer <customer token>" -H "Content-Type: application/json" \
  -d '{ "question": "why is it late?", "order_id": "<order id>" }'
```

```json
{ "answer": "The restaurant has accepted your order and is preparing it. The delay is in the kitchen: preparing the food took 34 minutes so far, and we expect at most 20 minutes.",
  "order_id": "...", "status": "ACCEPTED", "eta_minutes": null, "rider_location": "none",
  "delay": { "late": true, "category": "KITCHEN_SLOW", "minutes": 14 },
  "source": "ai", "tools_used": ["get_order_status", "get_delay_evidence"], "fallback_reason": null }
```

- `order_id` is optional. Without it: the order you asked about last, or your newest active one.
- **Gemini writes no text.** It calls three tools (`get_order_status`, `get_rider_eta`, `get_delay_evidence`) that read Postgres and Redis, then returns ids of approved sentences and the facts it relied on. Facts that differ from the tool results are rejected. This server writes the sentences from data read again at that moment.
- **It works without Gemini.** After 8 seconds, a rate limit, an outage, or a wrong or malformed reply, simple keyword rules choose the sentences instead. `source` is then `rules`, and `fallback_reason` says why.
- **Ownership is checked before Gemini is asked.** The tools take no input, so the model cannot name another order.
- **What Google receives:** the question with ids, emails and long numbers removed, up to three earlier questions and answers, and the tool results (status, minutes, delay category). No names, locations, items or ids. Personal details typed as ordinary words cannot be recognised. On Gemini's free tier Google may use this data to improve its products; a real service should use the paid tier.

Set `GEMINI_API_KEY` to turn Gemini on.

### Why orders are late

`GET /api/ops/delays?hours=24` shows counts and average delay per category, and the active orders that need attention. Admins see everything, a restaurant only its own orders. Categories come from timestamps, not from AI.

| Category | Evidence | Default limit |
|---|---|---|
| `AWAITING_PAYMENT` | placed, not paid | 5 min |
| `RESTAURANT_SLOW_TO_ACCEPT` | paid, not accepted | 5 min |
| `KITCHEN_SLOW` | accepted, not ready | 20 min |
| `NO_RIDER_AVAILABLE` / `RIDERS_DECLINED` | ready, no rider; "declined" after 2 refused or unanswered offers | 3 min |
| `RIDER_SLOW_TO_PICK_UP` | assigned, not picked up | 10 min |
| `RIDER_SLOW_ON_ROAD` | picked up, not delivered | our estimate + 10 min |
| `RIDER_OFFLINE` | a slow pickup or trip, and no ping for 60 seconds | same as the step |
| `UNKNOWN` | late in total, but no single step explains it | 45 min |

**These limits are our engineering assumptions.** The problem statement gives none. Each can be changed with a `DELAY_...` variable; see `.env.example`.

## Rate limits

Each logged-in user has a token bucket per kind of request. A request takes one token, and an empty bucket gives `429 RATE_LIMITED` with a `Retry-After` header in seconds.

| Bucket | Requests | At once | Refill |
|---|---|---|---|
| `support` | `POST /api/support/ask` | 20 | 20 per minute |
| `orders` | `POST /api/orders` | 200 | 300 per minute |
| `location` | `POST /api/riders/:id/location` | 60 | 120 per minute |
| `general` | every other request with a login | 300 | 600 per minute |
| `login` | failed logins, per email and IP address | 10 | 10 per 15 minutes |

- A request is charged to exactly one bucket. Requests refused with 401 or 403 cost nothing.
- Buckets live in Redis, so all API processes share them. If Redis fails or takes longer than 250 ms, requests are allowed.
- No limit: the payment webhook, `/health`, `/docs`, `/api/eval/actors` and registration.
- **The numbers are our assumptions.** Change them with the `RATE_...` variables in `.env.example`.
- The visitor's address comes from `X-Real-IP`, which Railway sets. Behind another host, check that clients cannot send this header themselves.

## AI usage log

I built this with Claude Code (Claude Opus 5.6), 23 to 26 December 2026. **Claude wrote most of the code, tests and documents.** I chose the direction, reviewed the designs and approved each part before it was built or deployed.

| Part | What AI did | What I decided |
|---|---|---|
| Setup | Proposed the stack and the first skeleton | Node; one repository, one image, two processes on Railway |
| Login, orders, payments, locations | Wrote code and tests | Approved the approach |
| Dispatch | Proposed the design, wrote code, race tests and the simulator | Asked for changes to the design before approving it; no deployment until tests and simulation passed |
| Live tracking | Proposed SSE and Redis Pub/Sub, wrote code and tests | Approved the design; no made-up tracking data |
| AI support | Proposed tools and approved sentences, wrote code and tests | Asked for changes twice: ownership checked in our code, as little personal data as possible to Google |
| Rate limits, batching, surge | Proposed designs, wrote code and tests | Set the conditions: each can be switched off, and normal dispatch keeps the final say |
| Checking | Ran the tests, simulations and live checks | No release unless the tests and simulations pass |
| Documents | Wrote README, ARCHITECTURE and WALKTHROUGH | Asked for the concept notes I learn from |

Inside the product, Gemini chooses which approved sentences answer a support question. It writes no text itself; see [AI support](#ai-support).
