# Walkthrough notes

## Foundation

**Why two processes from one image?** The API must answer quickly; dispatch waits on riders for up to 30 seconds. Separate processes mean slow dispatch work never blocks a request, and each can be scaled or restarted alone. One image means they can never run different versions of the code.

**What does `withTransaction` guarantee?** All the queries inside commit together or none do. If a step throws, we ROLLBACK. If the ROLLBACK itself fails, the connection is destroyed instead of going back to the pool half-finished.

**What if two API instances start at once and both migrate?** `pg_advisory_xact_lock` makes the second wait. When it gets the lock, it sees the migration is already recorded and skips it.

**How do you know the worker is alive?** It writes a Redis key every 10 s that expires after 30 s. If the worker dies, the key disappears and `/health` shows `worker: down`.

**Why does Redis use `noeviction`?** The job queue lives in Redis. With an eviction policy, a full Redis could silently delete a dispatch job. We prefer a loud write error.

**Why is an unexpected error just "Something went wrong"?** Internal messages can expose SQL or secrets. The full error goes to the server log only.
