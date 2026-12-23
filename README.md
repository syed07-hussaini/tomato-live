# Tomato Live

Order dispatch and live tracking backend: Node + TypeScript, Fastify, Postgres, Redis.

Status: foundation only. Features are added module by module.

## Run it locally

Needs Node 24+ and Docker.

```sh
npm install
cp .env.example .env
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
| `src/db.ts` | Postgres pool and `withTransaction` |
| `src/redis.ts` | Redis connection |
| `src/health.ts` | Health check and worker heartbeat |
| `migrations/` | Plain SQL, applied once each in name order |

Every error has the shape `{ "error": { "code", "message", "details"? } }`.
