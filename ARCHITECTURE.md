# Architecture

One Docker image, two processes, two stores. The [README](README.md) explains how to use it, and the [walkthrough](WALKTHROUGH.md) why it is built this way.

```mermaid
flowchart LR
  C[Customer] & R[Restaurant] & D[Rider] & P[Payment provider] --> API
  API["API process<br/>routes, validation, SSE"] --> PG[(Postgres<br/>the truth)]
  API --> RD[(Redis<br/>fast and replaceable)]
  API -. dispatch job .-> Q[[BullMQ queue in Redis]]
  Q --> W["Worker process<br/>dispatch, expiry, sweep"]
  W --> PG
  W --> RD
  API <-. Pub/Sub .-> RD
  API --> G[Gemini]
```

## Who owns what

| Part | Owns | If it fails |
|---|---|---|
| Postgres | Orders, offers, rider load, payments, history | Requests fail; nothing is lost |
| Redis | Rider positions, queue, Pub/Sub, rate limits | Orders stay safe in Postgres; dispatch waits until it is back |
| API | Every HTTP request and live stream | The worker keeps dispatching; clients reconnect |
| Worker | Finding riders, closing offers | The next worker's sweep finds everything left undone |
| Gemini | Choosing approved support sentences | Keyword rules answer |

## How an order gets a rider

```mermaid
flowchart TD
  A[Order READY] --> S{"Surge check (surge.ts)<br/>more waiting orders than free slots?"}
  S -- "no, off, or failed" --> O[This order]
  S -- "yes: a better one waits" --> F[That order first, then this one]
  O & F --> B{"Batch (batches.ts)<br/>fits with another order?"}
  B -- yes --> T
  B -- no --> N["Nearest eligible rider (offers.ts)"] --> T
  T["One transaction: lock order, offer, rider; reserve the slot"] --> X[30 second offer]
  X -- accepted --> Y[Rider assigned]
  X -- "refused or expired" --> A
```

| Layer | Decides | May write |
|---|---|---|
| Surge | Which waiting order goes first | Nothing. Its database connections are read-only |
| Batching | Whether two orders travel together | Offers and slots, in one transaction with the usual locks |
| Dispatch | Which rider, and whether it is still allowed | Offers, slots, assignments |

Surge and batching can each be switched off (`SURGE=false`, `BATCHING=false`, on the worker). Dispatch works without them.

## Rules the database enforces itself

- One order per customer and `Idempotency-Key`.
- One live offer per order.
- A rider's load is between 0 and their capacity.
- A payment event counts once.
- A batch has one rider and at most two orders.

## Locks

Always in the order: order, its offer, one rider. Two orders are locked in id order, or the second is only tried. That makes a deadlock impossible.
