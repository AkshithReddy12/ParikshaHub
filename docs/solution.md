# ParikshaHub — Solution Document

> Status: **design baseline (step 1)**. Sections marked _TODO_ are filled in as the build proceeds.
> The requirements baseline is [SRS v1.2](srs/ParikshaHub_SRS_v1.2.md) ([.docx](srs/ParikshaHub_SRS_v1.2.docx)).
> Companion documents: [data model](data-model.md), [OpenAPI](openapi.yaml), [events and queues](events.md),
> [operations](operations.md) (deployed setup written; result-day and admit-card plans to come).

## Contents

1. [Requirements I derived](#1-requirements-i-derived)
2. [Conflicts and open questions](#2-conflicts-and-open-questions)
3. [Architecture](#3-architecture) (including [3.3 Deployment](#33-deployment))
4. [Service and worker boundaries](#4-service-and-worker-boundaries)
5. [How the invariants are enforced](#5-how-the-invariants-are-enforced)
6. [Key flows](#6-key-flows)
7. [Decision records](#7-decision-records)
8. [Scenario status](#8-scenario-status)
9. [Known bugs and limitations](#9-known-bugs-and-limitations)
10. [Use of AI](#10-use-of-ai)

---

## 1. Requirements I derived

The full derived requirement set is the SRS (sections 5–13). In one paragraph: every brief invariant becomes a
database constraint **plus** service logic (SRS 8.1), every stakeholder statement maps to numbered requirements
(SRS 16.2), and the build order follows the brief's levels (SRS 15): platform foundation → scenarios 1, 2, 4, 7, 10
(Minimum) → 3, 5, 9, 11, 12, 13, 16 (Strong) → 6, 8, 14, 15, 17, 18 (Outstanding).

## 2. Conflicts and open questions

Recorded with decisions in SRS section 4 (D-01 … D-17) and section 17. The ones that most shape the architecture:

| ID | Conflict | Decision | Architectural consequence |
|---|---|---|---|
| D-01/02 | 9 lakh notifications in 30 min vs SMS 100/s with silent 2% drops; no same-channel duplicates | WhatsApp primary for the bulk, SMS in parallel; receipt window then fall back to the *other* channel, never resend on the same one | `channel_delivery` row unique per (notification, channel), `SENDING` recorded before the vendor call; Redis token bucket shared by all SMS replicas |
| D-04 | Re-run identical vs move only the cancelled centre's candidates | Base run + numbered delta runs, each a pure function of a frozen snapshot | Allocation is computed in memory from a snapshot, hashed, then persisted; deltas never touch other rows |
| D-05/06 | Scoring must not wait for manual review vs normalisation needs complete data | Raw scoring never waits; a shift's normalisation freezes only when it has no open review items; terminal states need a board decision | Normalisation is gated per shift; publication gated on all shifts |
| D-07 | Public QR vs no one sees another candidate's photo | Public QR returns validity + masked name + centre/shift only | Separate public read model with no PII beyond the masked name |
| D-09 | Never wrong vs must be correctable | Pre-publication verification run; corrections are new numbered revisions | Result revisions are insert-only; merit is rebuildable from history and compared by hash |
| D-12 | Departments need changes at once, even when down | Signed webhook with 72 h retries **and** a cursor-based pull API | `department_delivery` outbox + pull endpoint over the same revision log |

## 3. Architecture

### 3.1 Diagram

```mermaid
flowchart LR
  subgraph Clients
    WEB[React + Vite web app<br/>candidate / staff / helpdesk]
    PUB[Public: QR check,<br/>result lookup]
    DEPT[(Department endpoints<br/>simulator)]
  end

  subgraph Edge
    GW[gateway<br/>auth, RBAC, rate limit,<br/>traceparent, routing]
  end

  subgraph Services["Services (each owns its Postgres database)"]
    APP[application<br/>applications, documents, photo]
    CAT[catalog<br/>exams, centres, shifts,<br/>capacity, posts, departments]
    PAY[payment<br/>fees, orders, ledger, refunds]
    ALLOC[allocation<br/>runs, seats, exceptions]
    CARD[admitcard<br/>cards, QR tokens]
    SCAN[scanning<br/>upload sessions, sheets,<br/>attendance]
    EVAL[evaluation<br/>keys, objections, review,<br/>scoring, normalisation]
    RES[results<br/>merit, selection, revisions]
    NOTIF[notification<br/>candidate + department delivery]
    HIST[history<br/>append-only event archive,<br/>replay, trace lookup]
    READ[public-read<br/>card status, QR, result lookup,<br/>selection verify]
  end

  subgraph Workers["Workers (scaled independently)"]
    WPAY[payment-reconciler]
    WALLOC[allocation-worker]
    WCARD[card-worker<br/>priority + bulk]
    WSCAN[ingest-worker]
    WSCORE[scoring-worker]
    WSMS[sms-sender]
    WWA[whatsapp-sender]
    WDEP[department-deliverer]
  end

  subgraph Infra
    MQ{{RabbitMQ<br/>ph.events topic exchange<br/>ph.jobs work queues + DLQs}}
    PG[(PostgreSQL<br/>one database per service)]
    RD[(Redis<br/>read-model cache, clock,<br/>rate limiter)]
    S3[(SeaweedFS S3<br/>sheets, cards, photos, docs,<br/>result snapshots)]
  end

  subgraph Simulators
    SGW[payment gateway sim]
    SSMS[SMS vendor sim]
    SWA[WhatsApp vendor sim]
    SHUB[scanning hub sim]
  end

  WEB --> GW
  PUB --> GW
  GW --> APP & CAT & PAY & ALLOC & CARD & SCAN & EVAL & RES & NOTIF & READ
  SHUB -->|resumable batch upload| GW
  SGW -->|signed callbacks| GW
  SSMS -->|receipts| GW
  SWA -->|receipts| GW

  Services -->|outbox relay| MQ
  MQ -->|events + jobs| Services
  MQ --> Workers
  Workers -->|outbox| MQ
  WPAY --> SGW
  WSMS --> SSMS
  WWA --> SWA
  WDEP --> DEPT
  DEPT -->|pull by cursor| GW

  Services --- PG
  Workers --- PG
  READ --- RD
  WSMS --- RD
  Services --- S3
  Workers --- S3
```

### 3.2 Principles (from the brief's Architecture section)

| Brief requirement | How it is met |
|---|---|
| Services own their data and talk through events; no service reads another's DB | One PostgreSQL **database and login role per service**; a role can connect only to its own database. Data another service needs arrives as events and is kept as a local projection. |
| Workers fed by queues, scale independently, retry with back-off, dead-letter | Each worker is its owning service's code with a different entrypoint and its own container, so `docker compose up --scale card-worker=4` works. RabbitMQ quorum queues with a retry ladder and a DLQ per queue ([events.md §3](events.md#3-queues)). |
| Urgent work never waits behind bulk | Separate `*.priority` and `*.bulk` queues. Every card worker holds a dedicated priority consumer, so a priority job starts on the next free slot of *any* worker. |
| Back-pressure | Bounded prefetch per consumer; vendor senders take a token from a Redis bucket before each call and leave the message unacked (prefetch-bounded) while waiting; queue depth alerts. |
| State and announced events never disagree | Transactional **outbox** in every service: the state change and its event commit in one transaction; a relay publishes with publisher confirms and marks rows published. |
| Consumers cope with duplicates, lateness, reordering, old/new shapes | **Inbox** table (consumer, event ID) written in the same transaction as the effect; aggregate-version checks; additive-only minor versions and upcasters for majors. |
| Long-running processes coordinated by events, clear failure answer | **Saga record** per revised-key run (`key → rescore → normalise → revision → publish`); each step idempotent; after bounded retries the saga halts in `NEEDS_ATTENTION` and nothing partial is published. |
| Files in object storage | SeaweedFS (S3 API). Deterministic keys; DB rows hold key + SHA-256 only. |
| Read models rebuildable and up when sources are down | `public-read` owns Redis keys plus its own Postgres copy; fed by events; rebuilt by replaying from `history`. |
| Answer keys and normalisation are versioned data | `key_version`, `key_question`, `normalisation_version` rows; scoring rule version recorded on each mark. |
| Time can be told | Platform clock in Redis (`real` / `offset` / `frozen`) read through `@ph/platform/clock`; every deadline, publish gate and retry timer uses it. Delayed jobs live in a per-service `scheduled_job` table keyed on platform time, not broker TTLs. |
| One ID traces everything | W3C `traceparent` created at the gateway (or by a simulator), copied into every event envelope and job header, logged on every line; `history` answers `GET /trace/{traceId}`. |

### 3.3 Deployment

The same images, compose file and code run in two shapes; only environment variables and one compose override
differ (ADR-010). The public demo is **everything in containers on one EC2 instance**: no managed database, broker,
cache or object store.

| | Local (reviewer, tests, scenario runner, load test) | Public demo (one AWS EC2 instance) |
|---|---|---|
| Start | `docker compose up -d --build` | `docker compose -f docker-compose.yml -f deploy/aws/compose.aws.yml up -d` |
| App processes | **One container per service and per worker**, so any one can be scaled, killed or restarted alone (brief: Environment) | Services **bundled** into 3 app containers (`edge`, `core`, `workers`) plus 1 `simulators` container |
| PostgreSQL | Container; one database + role per service | Same container and layout, data on the instance's EBS volume |
| Object storage | SeaweedFS container (S3 API) | Same SeaweedFS container, data on EBS; presigned URLs served at `files.<host>` |
| Broker / cache | RabbitMQ and Redis containers | Same containers |
| TLS | none (localhost) | Caddy container with automatic Let's Encrypt certificates (NFR-SEC-004) |
| Backups | not needed | Daily EBS snapshots (Data Lifecycle Manager, 7 kept) + nightly `pg_dump` per service database |
| WhatsApp / SMS / gateway / hubs / departments | Simulators | Same simulators (no real sends) |
| Scale tests | Scenario runner at full or scaled size; load test | Demo data only; scenarios runnable on demand at small size |

```mermaid
flowchart LR
  U[Browser / reviewer] -->|HTTPS| CADDY
  subgraph EC2["EC2 t4g.medium (4 GB), Docker Compose, 30 GB gp3 EBS"]
    CADDY[caddy<br/>TLS, static web,<br/>files.host -> objectstore]
    EDGE[edge<br/>gateway + public-read + history]
    CORE[core<br/>application, catalog, payment, allocation,<br/>admitcard, scanning, evaluation, results, notification]
    WRK[workers<br/>all worker types, 1 replica each]
    SIM[simulators<br/>payment, SMS, WhatsApp, hub, department]
    MQ{{rabbitmq}}
    RD[(redis)]
    PG[(postgres<br/>database + role per service)]
    S3[(seaweedfs<br/>S3 API)]
  end
  CADDY --> EDGE
  CADDY --> S3
  EDGE --> CORE
  CORE <--> MQ
  WRK <--> MQ
  EDGE --- RD
  WRK --- RD
  CORE & WRK & EDGE --> PG
  CORE & WRK & EDGE --> S3
  WRK --> SIM
  SIM -->|callbacks| CADDY
  EC2 -.->|daily EBS snapshot| SNAP[(EBS snapshots)]
```

Bundling does not weaken the boundaries: inside a bundle each service keeps its own DB role and connection pool,
its own bucket credentials, its own queues, and its own port; services still talk only through the broker and HTTP.
Because code uses only the S3 API and connection URLs from env, moving to RDS, S3, Amazon MQ or ElastiCache later is a
configuration change (operations.md §9). Details, sizing and cost are in [operations.md](operations.md).

## 4. Service and worker boundaries

Boundary rule: **a service is the single writer of the data behind one invariant cluster**, so each invariant is
enforced by one database's constraints rather than by cross-service coordination.

| Service | Owns (single writer of) | Invariants it guards | Workers | Why this boundary |
|---|---|---|---|---|
| gateway | users, roles, sessions | 10 (authn/authz) | — | One place for auth, rate limits, trace creation; services trust signed internal identity headers. |
| application | applications, documents, photo versions, correction audit | 10 | — | PII lives here; everything downstream gets the minimum projection it needs. |
| catalog | exams, districts, proximity policies, centres, shifts, capacities, departments, posts, papers, publication schedule | — | — | Slow-changing reference data, versioned; emits `CentreCancelled`, capacity changes. |
| payment | fee obligations, orders, gateway events, ledger, refunds | 1 | payment-reconciler | Money needs one ledger with one set of unique constraints. Objection fees use the same machinery. |
| allocation | snapshots, runs, allocations, seat counters, exceptions | 2, 3 | allocation-worker | Capacity counters and the one-active-seat index must be in the same database as the allocation rows. |
| admitcard | cards, card jobs, QR tokens | 8 (cards) | card-worker | Bulk PDF generation scales separately; supersession is local. |
| scanning | upload sessions, manifests, sheets, responses, attendance | 4 (ingest) | ingest-worker | Ingest over poor networks is its own failure domain; dedup by logical sheet key. |
| evaluation | key versions, objections, review tasks, scoring runs, marks, normalisation versions, sagas | 4 (scoring), 5, 6 (completeness) | scoring-worker | Keys, marks and normalisation must change together and trace to each other. |
| results | result revisions, merit entries, selections, revision changes | 6 (gate), 7, 8 (selections) | — | Insert-only revisions; merit rebuild and hash compare live here. |
| notification | notifications, channel deliveries, receipts, department deliveries, acks | 9, 7 (dept side) | sms-sender, whatsapp-sender, department-deliverer | Vendor rate limits and per-channel dedup are one concern; each channel scales on its own. |
| public-read | Redis read models + Postgres copy: card status, QR validity, result lookup, selection verify | 6 (visibility), 8 (visibility), 10 | — | The only thing on the result-day hot path; has no synchronous dependency on any other service. |
| history | every event ever published (append-only) | 5, 18 (rebuild source) | — | Replay source for read models and merit rebuild; trace lookup. |

Simulators (each its own container with a fault-switch control API): payment gateway, SMS vendor, WhatsApp vendor,
scanning hub, department endpoint.

**Deliberate non-boundaries.** Identity is inside the gateway rather than its own service (one fewer hop, nothing else
writes users). Manual review lives inside evaluation (its outcomes feed scoring directly and gate normalisation).
The clock is a library over a Redis key, not a service, so it cannot be "down".

## 5. How the invariants are enforced

| # | Invariant | Constraint (see [data-model.md](data-model.md)) | Logic | Proven by |
|---|---|---|---|---|
| 1 | Fee once; refund once | `ledger_entry` partial unique (obligation) where `kind='CHARGE'`; unique `gateway_event.gateway_event_id`; unique `refund(source_type, source_id)`; partial unique open order per obligation | Order state machine (SRS FR-PAY-004); second success → `DUPLICATE_CHARGE` + automatic refund | Scenarios 1, 9; random payment sequences |
| 2 | No overfilled centre-shift | `CHECK (allocated_* <= capacity_*)` on `seat_counter`, updated in the allocation transaction | Serial deterministic assignment | Scenarios 2, 3; random sequences |
| 3 | One seat; identical re-run | Partial unique `allocation(candidate_id, exam_id) WHERE active` | Pure-function runs over a hashed snapshot | Scenarios 2, 3; random sequences |
| 4 | No sheet lost or scored twice | Unique logical sheet key; unique `mark(sheet_id, key_version_id)`; unique `scoring_chunk(run_id, chunk_no)` | Manifest completeness; reconciler for gaps | Scenarios 7, 11, 16; random sequences |
| 5 | Mark traces to image, key, normalisation | NOT NULL FKs mark → sheet checksum/key version; normalised mark → normalisation version | — | Scenarios 10, 14 |
| 6 | Publish only when complete; nobody early | Revision status machine; `publish_at` stored on the revision | Verification run; `public-read` decides visibility by platform clock per request | Scenarios 8, 12 |
| 7 | No silent change | `result_revision` insert-only (trigger rejects UPDATE of published rows); unique (exam, number) | Revision n+1 with reason and per-candidate changes | Scenario 14 |
| 8 | Replaced card/selection invalid everywhere | One current card per candidate (partial unique); supersession emits `AdmitCardInvalidated` | Read model flips QR validity on the event | Scenarios 3, 5, 14 |
| 9 | ≥1 channel; no same-channel duplicate | Unique `channel_delivery(notification_id, channel)` | `SENDING` before vendor call; vendor idempotency key; fallback only to the other channel | Scenarios 3, 13 |
| 10 | No one sees another's data | Owner checks at the service, not the client | Candidate ID taken from the session, never the URL | Cross-candidate tests on every endpoint |

## 6. Key flows

_TODO (filled as each flow is built): one candidate from application to published result, with event names and queues._

Sketch:

1. `POST /applications` → application commits row + `ApplicationSubmitted.v1` (outbox).
2. payment creates the ₹500 obligation (or `FeeWaived`). Candidate pays: order `PENDING`; callbacks and status queries
   converge to one `SUCCESS` → ledger `CHARGE` → `FeePaid.v1`.
3. allocation projects eligible candidates (`ApplicationSubmitted` + `FeePaid`/`FeeWaived`) and capacity
   (`CentreShiftConfigured`, `ProximityPolicyPublished` from catalog). The controller requests a run
   (`POST /admin/allocation/runs`), which queues `RunAllocation` on `allocation.runs`; the worker freezes and hashes
   the snapshot, computes the placements, writes them in resumable chunks under the seat-counter checks and marks the
   run `COMPUTED` (`AllocationRunCompleted.v1`). On approval it emits `AllocationChanged.v1` per seat. A resolution
   run (a delta run) then seats the exceptions in the nearest free seats, and is approved the same way.
4. admitcard enqueues `cards.bulk` (or `cards.priority` for reissues); card-worker renders the PDF to
   `cards/{candidateId}/v{n}.pdf`, commits `READY`, emits `AdmitCardReady.v1` → public-read + notification.
5. Hub uploads a batch; ingest-worker verifies and decodes; `SheetAccepted.v1` carries responses → evaluation.
6. Key versions publish; scoring-worker scores chunks; normalisation freezes per shift; `NormalisationComputed.v1`.
7. results builds merit + selections, verifies, prepares a hidden revision snapshot; public-read loads it; at
   `publish_at` (platform clock) it becomes visible; notification fans out; department deliveries are signed and sent.

## 7. Decision records

Short ADRs. Each: context → decision → consequences.

### ADR-001 Broker: RabbitMQ 4 (quorum queues)

- **Context.** The brief needs both *events* (fan-out to many consumers, versioned shapes) and *work queues*
  (competing consumers, retries with back-off, dead-letter queues, priority, back-pressure). It also needs history
  for rebuilds (Scenario 18) and read models.
- **Decision.** RabbitMQ 4 with quorum queues. Events go to a durable topic exchange `ph.events`, routing key
  `{producer}.{EventType}.v{major}`; each consuming service binds its own queue. Jobs go to direct exchange `ph.jobs`.
  Retries use a TTL retry-ladder (5 s, 30 s, 5 min) dead-lettering back to the work queue; quorum `delivery-limit`
  plus a DLX catches poison messages into `{queue}.dlq`.
- **Why not Kafka/Redpanda.** Replay is attractive, but per-message retry, DLQ, priorities and back-pressure would all
  be hand-built on top of offsets, and one poison message blocks its partition (bad for Scenario 16). We get replay
  instead from the per-service outbox tables plus the `history` archive.
- **Why not BullMQ / Redis Streams.** Fewer containers, but Redis would then be cache, rate limiter, clock *and*
  system of record for in-flight work. Losing the cache must not lose jobs.
- **Consequences.** At-least-once delivery everywhere, so every consumer is idempotent (inbox table). Ordering is not
  relied on; aggregate versions are.

### ADR-002 One PostgreSQL instance, one database and role per service

- **Decision.** A single Postgres container hosts `ph_application`, `ph_payment`, …, each owned by its own login role
  that has `CONNECT` only on its own database. Each service gets `DATABASE_URL` (and `DB_SCHEMA`, default `public`)
  from env. The same layout runs locally and on the demo instance.
- **Why.** Satisfies "no service reads another's database" in a way that the database enforces, not just by
  convention, while keeping the one-command setup and the demo light.
- **Consequences.** One instance is a shared failure and capacity domain; accepted for local and demo, stated in
  operations.md. Moving a service to its own instance (or to RDS, as one schema + role per service on a shared
  instance) is a `DATABASE_URL` / `DB_SCHEMA` change; migrations run with `search_path` set to `DB_SCHEMA`, so the
  same migration files serve either layout.

### ADR-003 ORM: Drizzle with SQL migrations

- **Decision.** Drizzle ORM + drizzle-kit generated SQL migrations, one migration folder per service.
- **Why.** The invariants rely on `CHECK` constraints, partial unique indexes and an insert-only trigger. Drizzle
  declares checks and partial indexes in the schema and lets us add raw SQL to a migration where needed; the
  generated SQL is reviewable in the repo.

### ADR-004 Object storage: SeaweedFS (S3 API)

- **Decision.** SeaweedFS in single-container mode with its S3 gateway.
- **Why.** MinIO's community edition stopped publishing images and was archived upstream in 2025, so it is no longer a
  safe default. SeaweedFS is Apache-2.0, runs as one container, and supports multipart upload and presigned URLs,
  which resumable hub uploads and card downloads need. Code uses only `@aws-sdk/client-s3`, so the store is swappable.
- **Buckets** are owned per service (`ph-application`, `ph-scanning`, `ph-cards`, `ph-results`). A cross-service read is
  an explicit, read-only grant on **immutable, versioned keys** (e.g. admitcard may read `photos/{id}/v{n}`), declared
  in `infra/seaweedfs/s3.json` locally.
- **Demo and later.** The demo deployment runs the same SeaweedFS container on the EC2 instance. Code touches storage
  only through the S3 API with `S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT` (host used when presigning URLs for browsers),
  `S3_REGION`, `S3_FORCE_PATH_STYLE` and per-service bucket names from env (`S3_BUCKET_CARDS`, …). Switching to
  Amazon S3 is a matter of clearing `S3_ENDPOINT` and using an instance role; no code changes.

### ADR-005 Transactional outbox + inbox in a shared platform library

- **Decision.** `@ph/platform` provides `withTransaction(tx => { …; outbox.add(event) })`, a relay loop
  (`SELECT … FOR UPDATE SKIP LOCKED`, publish with confirms, mark published), and `consume(queue, handler)` that wraps
  the handler with inbox dedup, trace propagation, aggregate-version checks, retry routing and DLQ.
- **Why.** Every invariant under "crash between the two" reduces to this one mechanism, written and tested once.
- **History.** Outbox rows are never pruned during an exam cycle; with the `history` archive they are the system's
  history for rebuilds.

### ADR-006 Platform clock

- **Decision.** Redis hash `ph:clock` with `mode ∈ {real, offset, frozen}`. The library caches it and refreshes on a
  pub/sub notification. Delayed work is stored as `scheduled_job(due_at)` rows and released by a poller comparing to
  the platform clock, so advancing the clock in a test releases the job immediately.
- **Why.** Broker TTLs run on wall time and cannot be "told" the time.

### ADR-007 Result publication by read-side clock check, not a cron switch

- **Decision.** A prepared revision is loaded into `public-read` *before* the instant, keyed by revision, with its
  `publish_at`. Each lookup picks the latest revision with `publish_at <= now()` (platform clock). Before the first,
  every lookup returns the same "not yet published" body, from the same code path.
- **Why.** There is no switch job that can be late, partially applied, or down. "Everyone at once" holds by
  construction across all replicas reading the same clock.

### ADR-008 Allocation as a pure function over a frozen snapshot

- **Decision.** `allocate(snapshot, algorithmVersion) → assignments`, computed in memory in the worker (9 lakh rows
  fit comfortably), hashed, then written in chunks under the seat-counter checks. Re-running a finalised snapshot only
  recomputes and compares hashes. Delta runs take the parent run's state plus the event (cancellation) as input.
- **Why.** Determinism (invariant 3) is a property of a pure function and an ordered input, not of a database race.

### ADR-009 Supporting choices (each is here because something needs it)

| Tool | Needed for |
|---|---|
| zod | Request validation and event payload schemas (one source for OpenAPI and events.md shapes) |
| amqplib | RabbitMQ client |
| ioredis | Read models, clock, token buckets |
| @aws-sdk/client-s3 + s3-request-presigner | Object storage, presigned URLs |
| pdfkit + qrcode | Admit card PDFs and QR codes |
| decimal.js | Exact normalisation arithmetic with half-up rounding (FR-SCORE-008) |
| pino | Structured JSON logs carrying `trace_id` |
| bcryptjs | Password hashing without native build steps |
| express-rate-limit + rate-limit-redis | Gateway rate limits, counted in Redis so every gateway replica shares them |
| http-proxy-middleware | Gateway forwarding to services (streams bodies, strips client identity headers, adds the signed identity) |
| vitest | Unit, integration and scenario tests |
| fast-check | Random action sequences with shrinking (TEST-004) |
| k6 (container) | Result lookup load test (TEST-005) |
| Caddy (demo deploy only) | TLS on the public URL with automatic certificates (NFR-SEC-004); routes `files.<host>` to SeaweedFS for presigned downloads |

### ADR-010 Deployment: everything in containers on one EC2 instance

- **Context.** The brief requires a public URL with demo data and a login per role; the reviewer's local run needs
  every component as its own container. This is a demo on the AWS free plan (credits for about 6 months), so it
  should cost little and be the same system the reviewer runs locally.
- **Decision.**
  1. **Twelve-factor config.** Every setting and secret comes from environment variables, validated at start-up with
     zod; nothing environment-specific is in code or images. On the instance, secrets live in a root-only `.env`
     generated at deploy time (or pulled from SSM Parameter Store); none are committed (NFR-SEC-003).
  2. **Bundling.** Each service and worker exports `start()`. The container entrypoint reads `PH_COMPONENTS`
     (e.g. `gateway,public-read,history`) and starts each listed component in the same Node process on its own port.
     Locally every container lists one component; on the demo three containers list several.
  3. **Health.** Every component serves `GET /healthz` (process alive) and `GET /readyz` (its DB, broker channel and
     Redis reachable); a bundle's container health check calls each of its components. Compose restarts unhealthy
     containers.
  4. **Hosting.** One EC2 `t4g.medium` (ARM, 4 GB) with a 30 GB gp3 volume runs the whole compose stack: Caddy, edge,
     core, workers, simulators, PostgreSQL, SeaweedFS, RabbitMQ and Redis. No RDS, S3, Amazon MQ or ElastiCache.
  5. **Backups.** Daily EBS snapshots of the data volume (Data Lifecycle Manager, keep 7) plus a nightly `pg_dump`
     of each service database to the same volume, so a single database can be restored without rolling back the
     whole disk.
  6. **Test control on the demo.** `TEST_CONTROL_ENABLED=true` on the demo so reviewers can run scenarios against it
     (brief: "runnable against the live system on demand"); the endpoints require the `BOARD_ADMIN` role and are
     audited. A real production deployment sets it to false.
- **Why not RDS + S3, or ECS.** For a demo they add cost and set-up without changing what is being demonstrated.
  Because storage is S3-API-only and every connection comes from env, they remain a configuration change, not a code
  change (operations.md §9).
- **Consequences.** Data durability rests on the EBS volume and its snapshots; the demo has no high availability and
  cannot carry the brief's full load. The load test runs locally and the operations document extrapolates. Killing one
  worker on the demo means restarting the `workers` bundle; the per-worker kill and scale demonstrations
  (Scenario 4 / 11 in the video) run locally.

## 8. Scenario status

_TODO — updated as each scenario lands._

| # | Scenario | Status | Test | Runner |
|---|---|---|---|---|
| 1 | Payment timeout, then two success callbacks an hour apart: one charge, PAID once | done | `services/payment/src/payment.int.test.ts` (platform clock, 40 concurrent callbacks), `tests/e2e/scenario1-payment.e2e.test.ts` (whole stack) | — |
| 2 | Base allocation run: capacity, accessibility first, same result twice, resumable; exceptions resolved | done | `services/allocation/src/allocate.test.ts` (rules, random capacity checks, resolution order), `services/allocation/src/allocation.int.test.ts` (same seed in two databases, capacity and accessibility checks, kill and resume, verifyOnly, resolution run, runs that fail or are discarded), `services/allocation/src/scale.int.test.ts` (9 lakh, on request), `tests/e2e/scenario2-allocation.e2e.test.ts` (whole stack) | — |
| 3 | Centre cancelled three days before: exactly its candidates moved (diff = those rows), their old cards invalid in the QR check, new cards READY, one notification each | done (sample size) | `services/catalog/src/catalog.int.test.ts` (cancel once, again emits nothing, started shift refused, stays cancelled), `services/allocation/src/allocate.test.ts` (D-16 order, accessibility first, deterministic), `services/allocation/src/relocation.int.test.ts` (30 in the cancelled shift and 30 others: exactly 30 rows changed, D-16 steps, 2 withdrawn as exceptions, one AllocationChanged each, discard gives the seats back, worker killed mid-write, a stale run refused at approval), `services/notification/src/notification.int.test.ts` (one notice per version, redelivery), `tests/e2e/scenario3-cancel.e2e.test.ts` (whole stack: cancel → relocation → approval → cards and QR → notifications) | — |
| 4 | Card worker killed halfway: no card missing, none generated twice | done | `services/admitcard/src/admitcard.int.test.ts` (worker killed at the 15th of 30 cards, duplicate job, lost job resent by the gap checker, own card only, bad photo), `services/admitcard/src/render.test.ts` (deterministic PDF, QR token), `tests/e2e/scenario4-cards.e2e.test.ts` (whole stack) | — |
| 5 | Photo changed after the card: only that card regenerated, on the priority queue ahead of the bulk run; the old card invalid in the public QR check within 60 s | done | `services/application/src/application.int.test.ts` (change after the deadlines, cutoff from the shift start, retry with the same key, same photo again, two quick changes, audit rows, refusal at the cutoff), `services/admitcard/src/reissue.int.test.ts` (30 cards: two photos changed mid-release redrawn while 19 bulk cards still waited; repeated and older events; reallocation, withdrawal, reseat, unknown venue; lost reissue resent on the priority queue), `services/public-read/src/public-read.int.test.ts` (FR-CARD-010 fields only, events in any order, Redis down), `tests/e2e/scenario5-photo.e2e.test.ts` (whole stack) | — |
| 6 | | not started | | |
| 7 | Upload breaks and resumes; batch uploaded twice: sheets = manifest, no duplicate sheet or scoring job | done | `services/scanning/src/scanning.int.test.ts` (upload cut and resumed, batch twice under the same and a new id, another image for a sheet, wrong checksums and another hub, ingest worker killed halfway, duplicate job, corrupt image quarantined), `services/scanning/src/omr.test.ts`, `tests/e2e/scenario7-scanning.e2e.test.ts` (whole stack) | — |
| 8–9 | | not started | | |
| 10 | Revised key (3 answers changed, 1 dropped): the shift re-scored once against the new version, normalisation recomputed, each candidate's explanation lists the 4 questions and the mark change | done | `services/evaluation/src/scoring.test.ts` (marking rules, changed questions, normalisation arithmetic against hand-worked and floating-point values), `services/evaluation/src/evaluation.int.test.ts` (3 shifts of 30 sheets: provisional keys published together, revision of one shift with the scoring worker killed halfway, duplicate chunk job, normalisation versions, every S1 candidate's explanation, a late sheet, refusals), `tests/e2e/scenario10-keys.e2e.test.ts` (whole stack: hub upload → ingest → evaluation → scoring-worker) | — |
| 11–15 | | not started | | |
| 16 | Corrupt sheet image: quarantined, later sheets processed, an alert names the hub and batch | done (sample size) | `services/scanning/src/quarantine.int.test.ts` (30 sheets, one cut short and one damaged in storage: both quarantined on the first attempt, the 28 others accepted in order, nothing retried or dead-lettered, rescans clear them), `services/notification/src/alerts.int.test.ts` (one alert per hub and batch, redelivery, resolve on rescans, clear before quarantine, a rescan quarantined again, a clear racing its quarantine, acknowledgement, roles), `tests/e2e/scenario16-quarantine.e2e.test.ts` (whole stack: upload → quarantine → alert → acknowledge → rescan → resolved) | — |
| 17–18 | | not started | | |

## 9. Known bugs and limitations

- Web app (`apps/web`): a demo front end, built role by role. This version has sign-in, registration, role menus,
  the public QR check (paste the code's text; no camera scanning), the candidate's and the board administrator's
  screens, the exam controller's allocation, admit-card, notification, answer-key, scoring, marks and alert screens,
  and the scanning hub's batch upload (sheets picked as files named by roll number; a real hub would send from its
  scanner software). Roles with no screens yet (finance, subject expert, evaluator, department) show an empty menu. The candidate API has no list of districts or posts, so the
  application form offers the demo exam's (D01 to D30, P01 to P05) from `apps/web/src/demo.ts`; a real exam would
  serve them from the catalog. The catalog API has no list of exams either, so the exam setup screens work on the
  demo exam (`EXAM-2026`). The session token is kept in the tab's `sessionStorage` (cleared when the tab closes;
  the page's CSP allows scripts from its own origin only).
- Allocation: one base run per exam. A second base run after finalisation (FR-ALLOC-007 "explicit approval") and
  `ApplicationCorrected` changes to preferences are not built yet. Exceptions are resolved by a resolution run
  (nearest free seat), not one by one by an administrator.
- Centre cancellation (Scenario 3): measured at sample size (30 moved, operations.md §2.1), not with 900. The
  relocation run needs the controller's approval, like every run, so cards change only after that. A run computed
  before a cancellation that still seats someone in the cancelled shift is refused at approval and must be discarded
  and run again by hand; a relocation run discarded by mistake is asked for again by hand
  (`relocateCancelled`); it is not queued again automatically, since a discard may be deliberate. `effectiveAt` is
  recorded, not scheduled: the cancellation takes effect when it is made, and a future time is refused.
  There is no un-cancel. Notifications go to a log sink (one row per candidate per allocation version); WhatsApp, SMS,
  receipts and the base-run "allocation and card ready" notice come with Scenario 13.
- A capacity cut below seats already claimed fails the seat checks in allocation's projection and goes to the DLQ;
  catalog does not yet refuse it up front (it does not know claimed seats).
- The run holds the whole snapshot in memory: 463 MB peak for 9 lakh candidates locally (heap capped at 512 MB in the
  768 MB workers budget). Not yet measured on the demo instance.
- Admit cards: sized from a 30-card sample, not a 9 lakh run (operations.md §3). The PDF uses the standard Helvetica
  font, so only printable ASCII appears; any other character prints as `?` (a Unicode font is a later step). No queue
  position (Scenario 6) and no invigilator scan (FR-CARD-011) yet. A card whose photo is unreadable ends `FAILED` and
  is redrawn when a new photo arrives.
- Photo change and reissue (Scenario 5): the new photo is checked like the original (size, SHA-256, type by content);
  there is no face detection ("face present" in Section 5.2). A change of venue details or shift time
  (`CentreShiftConfigured`) does not reissue the cards already printed for that centre-shift; only a candidate's own
  photo, seat or application version does. `cardReissue` in the response says whether the candidate holds a seat, not
  whether a card was already made (before the release the first card simply uses the new photo). The candidate is not
  notified of a photo change yet (Scenario 13). The public QR check answers from Postgres behind a 10-second Redis
  cache that the projection drops on every change; card status and results in public-read come later. Its limit of 30
  checks a minute per client address would throttle gate staff scanning behind one shared address; a real deployment
  would give invigilators the authenticated scan (FR-CARD-011, not built) or raise the limit for known addresses.
- Scanning: sized from a 40-sheet sample, not a 9 lakh upload (operations.md §4). Recognition is simulated: the
  simulated scanner writes the marks into the PNG, and the worker checks the image is whole and reads them; real
  optical mark recognition, manual review of unreadable sheets (FR-SCAN-006), attendance and `MISSING_SHEET_SUSPECTED`
  are not built. Hubs sign in like other roles (a HUB session), not with an `X-Hub-Key`, and share the gateway's
  general rate limit, which a busy hub would exceed.
- Evaluation (Scenario 10): sized from a 90-sheet sample (operations.md §5). Objections (Scenario 9), manual review of
  unreadable sheets (Scenario 8: they wait as `NEEDS_REVIEW`, unscored), attendance and the per-shift normalisation
  gate on open review and attendance (FR-SCORE-007) are not built: a normalisation covers the scorable sheets that are
  in. A mark the scanner could not tell (`?`) on a readable sheet counts as blank until review exists. One sheet per
  roll number per shift (a second serial is ignored). `NormalisationComputed` carries the statistics and hash but not
  yet the marks file (`marksObjectKey` comes with the results service). A sheet arriving after the last normalisation
  is scored at once but is only normalised by the next key publication or `POST /admin/normalisation`. A normalisation
  writes all of its `normalised_mark` rows in one transaction (9 lakh rows for a full exam; not tried at that size).
- Corrupt sheets (Scenario 16): alerts are stored and logged at `error` level, not paged; a production log alarm or
  pager adapter is not built. Only quarantined sheets raise alerts so far (DLQ depth and missing sheets come later).
  An alert lists every sheet of its batch, so its size grows with the number of corrupt sheets in one batch.

## 10. Use of AI

_TODO — where AI was used and how its output was checked._
