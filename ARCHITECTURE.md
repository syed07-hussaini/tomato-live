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

## Data model

```mermaid
erDiagram
  users ||--o| riders : "is a"
  users ||--o{ orders : "places or cooks"
  riders |o--o{ orders : delivers
  orders ||--o{ order_events : "has history"
  orders ||--o{ payment_events : "is paid by"
  orders ||--o{ offers : "is offered in"
  riders ||--o{ offers : receives
  riders ||--o{ batches : gets
  batches |o--o{ offers : groups
```

| Table | One row is | Worth knowing |
|---|---|---|
| `users` | Someone who can log in | `role`, and a location for restaurants |
| `riders` | A rider's room | `capacity`, and `load`: open offers plus undelivered orders |
| `orders` | One order | `status`, `payment_status`, `rider_id`, total in whole paise, and `version`, which grows with every visible change |
| `order_events` | One status change | The timeline that delay reasons are read from |
| `payment_events` | One payment message | The provider's event id is the primary key |
| `offers` | One order offered to one rider | `expires_at`; never deleted, because the history decides who is asked next |
| `batches` | Two offers on one route | The two offers point to it |

Rider positions are not in Postgres. Redis holds a geo index and a last-seen time per rider.

## Rules the database enforces itself

- One order per customer and `Idempotency-Key`.
- One live offer per order.
- A rider's load is between 0 and their capacity.
- A payment event counts once.
- A batch has one rider and at most two orders.

## Locks

Always in the order: order, its offer, one rider. Two orders are locked in id order, or the second is only tried. That makes a deadlock impossible.

## Trade-offs

| Choice | Instead of | What we gain | What it costs |
|---|---|---|---|
| Positions only in Redis | A row per ping in Postgres | Each ping overwrites the last one, so writes stay cheap | No history of where a rider was |
| Row locks in Postgres | Locks in Redis | The lock and the data change succeed or fail together | Every assignment needs the database |
| The slot is reserved when the offer is made | Checking room at accept | Accepting in time never fails for lack of room | A silent rider blocks one slot for 30 seconds |
| One offer at a time | Asking several riders at once | No race between riders, nobody accepts in vain | A slow answer delays the order up to 30 seconds |
| Queue plus a sweep every 2 seconds | Only the queue | A lost job or a crash repairs itself | A small query every 2 seconds |
| SSE | WebSocket | Plain HTTP, and a reconnect simply starts with the current state | One direction only, which is all tracking needs |
| Gemini picks approved sentences | Free text from the model | It cannot invent a status | Answers sound less natural |
| Straight line x 1.3 for the ETA | A maps service | No cost, no outage, no delay | No roads or traffic |
| Rate limits let requests through when Redis fails | Refusing them | An outage of the limiter does not stop orders | No limits during that time |
| One image, two processes | Many small services | Simple to deploy and test | Both are released together |
| Batching skips an order that is locked | Waiting for it | Dispatch never waits for a batch | Two orders that fit are sometimes offered separately |
