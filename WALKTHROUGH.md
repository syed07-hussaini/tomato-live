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
