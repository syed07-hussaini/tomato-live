# Tomato Live

Order dispatch and live tracking backend: Node + TypeScript, Fastify, Postgres, Redis.

Status: login, roles, orders and idempotency work. Payments, locations, dispatch, tracking and AI support are not built yet.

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
| `src/worker.ts` | Background process; dispatch will run here |
| `src/app.ts` | Routes, validation, error format, OpenAPI docs |
| `src/auth.ts` | Password hashing, tokens, `requireRole` |
| `src/order-state.ts` | The table of legal status moves |
| `src/orders.ts` | Create, read and move orders |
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
