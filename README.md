# Tomato Live

Order dispatch and live tracking backend: Node + TypeScript, Fastify, Postgres, Redis.

Live: https://tomato-live-production-b4499c05.up.railway.app ([docs](https://tomato-live-production-b4499c05.up.railway.app/docs), [health](https://tomato-live-production-b4499c05.up.railway.app/health))

Status: login, roles, orders, idempotency, payments, rider locations, dispatch and live tracking work. AI support is not built yet.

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

One Docker image runs as two processes.

| File | Job |
|---|---|
| `src/api.ts` | Starts the HTTP API; applies database migrations first |
| `src/worker.ts` | Background process: finds riders for orders, expires offers, marks silent riders offline |
| `src/app.ts` | Routes, validation, error format, OpenAPI docs |
| `src/auth.ts` | Password hashing, tokens, `requireRole` |
| `src/order-state.ts` | The table of legal status moves |
| `src/orders.ts` | Create, read and move orders |
| `src/offers.ts` | Dispatch rules: offer, accept, reject, expire, and each rider's load |
| `src/dispatch-queue.ts` | Queue, worker and recovery sweep around those rules |
| `src/rider-locations.ts` | Rider positions in Redis: save and announce, nearest, offline sweep |
| `src/tracking.ts` | Follows orders for everyone connected to this process |
| `src/announce.ts` | Redis channels that carry news between processes |
| `src/eta.ts` | Distance and arrival estimate |
| `src/webhook-signature.ts` | Signs and verifies payment messages |
| `src/payments.ts` | Applies a verified payment once |
| `src/routes/` | HTTP routes and their schemas |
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

**ETA** = straight-line distance x 1.3 at 20 km/h. Before pickup it covers rider to restaurant, 2 minutes at the counter, and restaurant to customer. Known limits: 1.3 and 20 km/h are assumptions, there is no traffic data, and a second order on the same trip is not counted.

Browsers' `EventSource` cannot send an `Authorization` header. Use `fetch` and read the stream, as `scripts/track.ts` does. Tokens in the URL are not supported because URLs end up in logs.
