# ParikshaHub — Data Model

Each service owns one PostgreSQL database reached through its own login role (ADR-002), locally and on the demo
instance. Table names below are unqualified; each service sets `search_path` to its `DB_SCHEMA` (default `public`). The DDL below is the **design contract**; the Drizzle schema in
`services/<name>/src/db/schema.ts` must produce exactly these tables, constraints and indexes, and the generated
migrations in `services/<name>/drizzle/` are the source of truth at runtime.

Conventions:

- IDs are `uuid` (v7, time-ordered) unless a natural key exists. Money is `bigint` **paise** (₹500 = 50000).
- Every timestamp is `timestamptz` and comes from the **platform clock**, not `now()`, except `received_at`-style
  audit columns that record wall time deliberately.
- Personal data that is not needed in clear is stored encrypted (`*_enc bytea`, AES-256-GCM) with a lookup hash
  (`*_hash`) where equality search is needed.
- Constraints that enforce a brief invariant are tagged `-- INV n`.

Contents: [Shared tables](#0-shared-tables-in-every-service) ·
[gateway](#1-gateway-identity) · [application](#2-application) · [catalog](#3-catalog) · [payment](#4-payment) ·
[allocation](#5-allocation) · [admitcard](#6-admitcard) · [scanning](#7-scanning) · [evaluation](#8-evaluation) ·
[results](#9-results) · [notification](#10-notification) · [public-read](#11-public-read) · [history](#12-history) ·
[Object storage keys](#13-object-storage-keys) · [Projections](#14-projections-what-each-service-copies-from-events)

---

## 0. Shared tables (in every service)

`outbox`, `inbox` and `projection_cursor` are created by `runPlatformMigrations()` from `packages/platform/drizzle/`
(bookkeeping table `__ph_platform_migrations`), so services do not redeclare them in their own Drizzle schema.

```sql
-- Transactional outbox. Written in the same transaction as the state change. Never pruned during an exam cycle.
CREATE TABLE outbox (
  seq               bigserial PRIMARY KEY,           -- publish order within this service
  event_id          uuid        NOT NULL UNIQUE,
  event_type        text        NOT NULL,            -- e.g. 'FeePaid'
  schema_version    text        NOT NULL,            -- '1.0', '2.0'
  aggregate_type    text        NOT NULL,
  aggregate_id      text        NOT NULL,
  aggregate_version bigint      NOT NULL,
  payload           jsonb       NOT NULL,
  trace_id          text        NOT NULL,
  causation_id      uuid,                            -- event or command that caused this one
  job_queue         text,                            -- NULL: event to ph.events; else a work queue on ph.jobs
  occurred_at       timestamptz NOT NULL,            -- platform clock
  published_at      timestamptz                      -- set by the relay after broker confirm
);
CREATE INDEX outbox_unpublished ON outbox (seq) WHERE published_at IS NULL;
-- schema_version is part of the key so a v1 + v2 dual-publish during a major migration (events.md §5) never collides.
CREATE UNIQUE INDEX outbox_aggregate_version ON outbox (aggregate_type, aggregate_id, aggregate_version, event_type, schema_version);

-- Inbox: one row per (consumer, event) processed, written in the same transaction as the effect.
CREATE TABLE inbox (
  consumer     text        NOT NULL,                 -- queue/handler name
  event_id     uuid        NOT NULL,
  processed_at timestamptz NOT NULL,
  PRIMARY KEY (consumer, event_id)
);

-- Last applied aggregate version per projected aggregate (drop older, detect gaps).
CREATE TABLE projection_cursor (
  aggregate_type    text   NOT NULL,
  aggregate_id      text   NOT NULL,
  applied_version   bigint NOT NULL,
  PRIMARY KEY (aggregate_type, aggregate_id)
);

-- Delayed work on platform time (ADR-006).
CREATE TABLE scheduled_job (
  id          uuid PRIMARY KEY,
  job_type    text        NOT NULL,                  -- the job's event type, e.g. 'QueryOrderStatus'
  job_queue   text        NOT NULL,                  -- work queue on ph.jobs, e.g. 'payment.reconcile'
  dedup_key   text        NOT NULL UNIQUE,           -- e.g. 'reconcile:order:<id>:2'
  payload     jsonb       NOT NULL,
  due_at      timestamptz NOT NULL,
  released_at timestamptz,
  trace_id    text        NOT NULL
);
CREATE INDEX scheduled_job_due ON scheduled_job (due_at) WHERE released_at IS NULL;
-- Release (any number of replicas): in ONE transaction,
--   SELECT ... WHERE released_at IS NULL AND due_at <= :platformNow ORDER BY due_at LIMIT n FOR UPDATE SKIP LOCKED;
--   insert the job into the outbox; set released_at = :platformNow.
-- A job is therefore released exactly once, and never before its due time on the platform clock.

-- Idempotency-Key replay store (openapi.yaml "Idempotency"). Claimed by the insert, and the stored response is written
-- in the same transaction as the effect: a failed attempt leaves no row, a concurrent duplicate waits on the key and
-- then replays.
CREATE TABLE idempotency_key (
  scope        text        NOT NULL,                 -- e.g. 'candidate:<id>'
  key          text        NOT NULL,
  request_hash bytea       NOT NULL,                 -- sha256 of the canonical body; a different body → 422 IDEMPOTENCY_KEY_REUSED
  status_code  int         NOT NULL,
  body         jsonb       NOT NULL,
  created_at   timestamptz NOT NULL,
  PRIMARY KEY (scope, key)
);

-- Append-only audit, hash-chained (FR-AUD-001..003).
CREATE TABLE audit_event (
  seq          bigserial PRIMARY KEY,
  actor        text        NOT NULL,                 -- user id or 'service:<name>'
  action       text        NOT NULL,
  entity_type  text        NOT NULL,
  entity_id    text        NOT NULL,
  summary      jsonb       NOT NULL,                 -- masked before/after
  trace_id     text        NOT NULL,
  at           timestamptz NOT NULL,
  prev_hash    bytea,
  hash         bytea       NOT NULL                  -- sha256(prev_hash || canonical row)
);
-- Trigger: audit_event rejects UPDATE and DELETE.
```

---

## 1. gateway (identity)

```sql
CREATE TYPE role AS ENUM ('CANDIDATE','BOARD_ADMIN','CONTROLLER','FINANCE','SUBJECT_EXPERT',
                          'EVALUATOR','HELPDESK','INVIGILATOR','DEPARTMENT','HUB');
CREATE TABLE app_user (
  id             uuid PRIMARY KEY,
  username       text NOT NULL UNIQUE,
  password_hash  text NOT NULL,                      -- bcrypt
  role           role NOT NULL,
  candidate_id   uuid,                               -- CANDIDATE only
  department_id  text,                               -- DEPARTMENT only
  hub_id         text,                               -- HUB only
  centre_shift_id text,                              -- INVIGILATOR scope
  disabled       boolean NOT NULL DEFAULT false,
  CHECK ((role = 'CANDIDATE') = (candidate_id IS NOT NULL))
);
CREATE TABLE session (
  id          uuid PRIMARY KEY,                      -- opaque token = random 256-bit, stored hashed
  token_hash  bytea NOT NULL UNIQUE,
  user_id     uuid NOT NULL REFERENCES app_user(id),
  expires_at  timestamptz NOT NULL
);
```

---

## 2. application

```sql
-- The application id is reserved on the candidate's first upload, before the form is submitted, so uploads can be
-- stored under docs/{applicationId}/... and attached later. There is no DRAFT row: `application` is written at submit.
CREATE TABLE candidate_application (
  exam_id         text NOT NULL,
  candidate_id    uuid NOT NULL,
  application_id  uuid NOT NULL UNIQUE,
  created_at      timestamptz NOT NULL,
  PRIMARY KEY (exam_id, candidate_id)
);

CREATE TYPE application_status AS ENUM ('DRAFT','SUBMITTED','WITHDRAWN');
CREATE TYPE fee_status AS ENUM ('DUE','PAID','WAIVED');      -- copy of payment's obligation, from FeePaid / FeeWaived
CREATE TABLE application (
  id                    uuid PRIMARY KEY REFERENCES candidate_application(application_id),
  exam_id               text NOT NULL,
  candidate_id          uuid NOT NULL,                       -- from gateway user
  roll_no               text UNIQUE,                         -- assigned at submit
  status                application_status NOT NULL,
  submitted_at          timestamptz,                         -- immutable once set (trigger), D-15 / FR-APP-012
  full_name             text NOT NULL,
  dob                   date NOT NULL,
  gender                text NOT NULL,
  guardian_name         text NOT NULL,
  mobile_enc            bytea NOT NULL,
  mobile_hash           bytea NOT NULL,                      -- keyed hash, for lookup without decrypting
  mobile_last4          text NOT NULL,                       -- shown masked to the candidate
  whatsapp_capable      boolean NOT NULL,
  photo_id_type         text NOT NULL,
  photo_id_enc          bytea NOT NULL,
  photo_id_last4        text NOT NULL,
  category              text NOT NULL,                       -- GEN / SC / ST / ...
  fee_waiver_claimed    boolean NOT NULL,
  district_prefs        text[] NOT NULL CHECK (cardinality(district_prefs) = 3),
  post_prefs            text[] NOT NULL CHECK (cardinality(post_prefs) BETWEEN 1 AND 5),
  needs_ground_floor    boolean NOT NULL DEFAULT false,
  needs_scribe          boolean NOT NULL DEFAULT false,
  photo_version         int  NOT NULL DEFAULT 1,
  photo_key             text NOT NULL,                       -- photos/{id}/v{n}.{jpg|png}
  signature_key         text NOT NULL,                       -- signatures/{id}/v{n}.{jpg|png}
  fee_status            fee_status NOT NULL DEFAULT 'DUE',
  version               bigint NOT NULL DEFAULT 1,           -- aggregate version for events
  UNIQUE (exam_id, candidate_id),
  CHECK (NOT needs_scribe OR needs_ground_floor)             -- scribe seats are ground-floor seats (D-03)
);

-- Every photo the application has had (Section 5.2). PUT /me/application/photo adds the next version under a row lock
-- on the application; the row is the audit: the key it replaced and who replaced it (FR-APP-009).
CREATE TABLE photo_version (
  application_id uuid NOT NULL REFERENCES application(id),
  version        int  NOT NULL,
  object_key     text NOT NULL,
  sha256         bytea NOT NULL,
  uploaded_at    timestamptz NOT NULL,
  previous_key   text,                                        -- the photo replaced (null for v1)
  changed_by     text,                                        -- the user id from the session (null for v1)
  PRIMARY KEY (application_id, version)
);

-- Projections for the photo cutoff (D-08): photo_cutoff_hours before the start of the candidate's shift.
-- Migration 0001_photo_cutoff.sql. No seat (or no shift time yet) = no cutoff to enforce.
CREATE TABLE candidate_seat (                                 -- from AllocationChanged, newer allocation_version wins
  candidate_id       uuid PRIMARY KEY,
  exam_id            text NOT NULL,
  allocation_version int  NOT NULL,
  active             boolean NOT NULL,
  centre_shift_id    text
);
CREATE TABLE shift_start (                                    -- from CentreShiftConfigured, newer version wins
  centre_shift_id    text PRIMARY KEY,
  exam_id            text NOT NULL,
  starts_at          timestamptz NOT NULL,
  version            bigint NOT NULL
);

CREATE TABLE document_type (                                  -- per exam, FR-DOC-001
  exam_id        text NOT NULL,
  code           text NOT NULL,                               -- MARKS_10TH, CASTE, DISABILITY, PHOTO_ID, ...
  required_when  text NOT NULL,                               -- ALWAYS | CATEGORY_CLAIM | ACCESSIBILITY | POST_REQUIRES | CONFIG
  max_bytes      int  NOT NULL DEFAULT 2097152,
  PRIMARY KEY (exam_id, code)
);
CREATE TYPE doc_review AS ENUM ('PENDING_REVIEW','ACCEPTED','REJECTED');
-- One presigned upload slot (FR-DOC-003). The browser PUTs the file to incoming/{id}; when it is attached or submitted
-- the service checks it (present, same size and SHA-256, magic bytes match the type) and writes those bytes to
-- object_key itself. A verified slot is final: no upload URL is issued for it again.
CREATE TYPE upload_purpose AS ENUM ('PHOTO','SIGNATURE','DOCUMENT');
CREATE TABLE upload (
  id             uuid PRIMARY KEY,
  application_id uuid NOT NULL REFERENCES candidate_application(application_id),
  purpose        upload_purpose NOT NULL,
  doc_type       text NOT NULL,                               -- '' for photo and signature
  version        int  NOT NULL,
  object_key     text NOT NULL UNIQUE,
  content_type   text NOT NULL,
  bytes          int  NOT NULL,
  sha256         bytea NOT NULL,
  created_at     timestamptz NOT NULL,
  expires_at     timestamptz NOT NULL,                        -- of the presigned URL
  verified_at    timestamptz,
  UNIQUE (application_id, purpose, doc_type, version),
  UNIQUE (application_id, purpose, doc_type, sha256)          -- the same file again = the same slot
);

CREATE TABLE application_document (
  application_id uuid NOT NULL REFERENCES candidate_application(application_id),
  doc_type       text NOT NULL,
  version        int  NOT NULL,
  object_key     text NOT NULL,                               -- docs/{applicationId}/{type}/v{n}
  sha256         bytea NOT NULL,
  content_type   text NOT NULL,
  bytes          int  NOT NULL,
  review_status  doc_review NOT NULL DEFAULT 'PENDING_REVIEW',
  review_reason  text,
  uploaded_at    timestamptz NOT NULL,
  PRIMARY KEY (application_id, doc_type, version),
  UNIQUE (application_id, doc_type, sha256)                   -- same file again = no new version (FR-DOC-005)
);

CREATE TABLE application_window (                             -- per exam, platform-clock times
  exam_id               text PRIMARY KEY,
  opens_at              timestamptz NOT NULL,
  closes_at             timestamptz NOT NULL,
  correction_closes_at  timestamptz NOT NULL,
  photo_cutoff_hours    int NOT NULL DEFAULT 48,
  CHECK (opens_at < closes_at AND closes_at < correction_closes_at)
);
CREATE SEQUENCE roll_no_seq;                                  -- roll number = 'R' || lpad(nextval, 8, '0')
-- correction_audit = audit_event rows with action 'APPLICATION_CORRECTED' (masked before/after).
```

---

## 3. catalog

```sql
CREATE TABLE exam (
  id           text PRIMARY KEY,
  name         text NOT NULL,
  timezone     text NOT NULL DEFAULT 'Asia/Kolkata',
  fee_paise    bigint NOT NULL DEFAULT 50000,
  objection_fee_paise bigint NOT NULL DEFAULT 10000
);
CREATE TABLE district (code text PRIMARY KEY, name text NOT NULL);
CREATE TABLE proximity_policy (                               -- versioned, FR-CENT-005
  version       int  NOT NULL,
  district_code text NOT NULL REFERENCES district(code),
  nearby        text[] NOT NULL,                              -- ordered
  PRIMARY KEY (version, district_code)
);
CREATE TABLE centre (
  code          text PRIMARY KEY,                             -- sort order for allocation
  district_code text NOT NULL REFERENCES district(code),
  name          text NOT NULL,
  address       text NOT NULL,
  version       bigint NOT NULL DEFAULT 1                     -- If-Match / ETag on PUT /admin/catalog/centres/{code}
);
CREATE TABLE shift (
  id            text PRIMARY KEY,                             -- 'S1','S2','S3' (sort order)
  exam_id       text NOT NULL REFERENCES exam(id),
  starts_at     timestamptz NOT NULL,
  reporting_at  timestamptz NOT NULL,
  gate_closes_at timestamptz NOT NULL,
  paper_id      text NOT NULL UNIQUE                          -- different paper per shift
);
CREATE TYPE centre_shift_status AS ENUM ('ACTIVE','CANCELLED');
CREATE TABLE centre_shift (
  id               text PRIMARY KEY,                          -- '{centre}:{shift}'
  centre_code      text NOT NULL REFERENCES centre(code),
  shift_id         text NOT NULL REFERENCES shift(id),
  general_seats    int  NOT NULL CHECK (general_seats >= 0),
  ground_floor_seats int NOT NULL CHECK (ground_floor_seats >= 0),
  scribe_slots     int  NOT NULL CHECK (scribe_slots >= 0 AND scribe_slots <= ground_floor_seats),
  status           centre_shift_status NOT NULL DEFAULT 'ACTIVE',
  version          bigint NOT NULL DEFAULT 1,
  UNIQUE (centre_code, shift_id)
);
-- Total seats = general_seats + ground_floor_seats. Brief range 200..1,200 is validated in the API.
-- Each change to a centre-shift (capacity, venue, shift times) increments its version and emits
-- CentreShiftConfigured with the full state. POST /admin/centres/{code}/cancel sets status CANCELLED for good (a
-- later capacity change keeps it), bumps the centre's and each shift's version, writes config_change rows with the
-- reason, and emits CentreCancelled in the same transaction (FR-CENT-003). A shift that has started is refused.
CREATE TABLE config_change (                                  -- audit of every change, FR-CENT-004
  seq           bigserial PRIMARY KEY,
  actor         text NOT NULL,                                -- user id from the gateway identity
  entity        text NOT NULL,                                -- district | proximity_policy | centre | centre_shift | shift
  entity_id     text NOT NULL,
  version       bigint NOT NULL,
  body          jsonb NOT NULL,                               -- the new state
  at            timestamptz NOT NULL
);                                                            -- append-only (trigger refuses UPDATE and DELETE)
CREATE TABLE department (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  webhook_url   text NOT NULL,
  secret_ref    text NOT NULL                                 -- name of the secret, never the secret
);
CREATE TABLE post (
  id            text PRIMARY KEY,
  exam_id       text NOT NULL REFERENCES exam(id),
  department_id text NOT NULL REFERENCES department(id),
  title         text NOT NULL,
  vacancies     int  NOT NULL CHECK (vacancies > 0)
);
CREATE TABLE publication_schedule (
  exam_id       text PRIMARY KEY REFERENCES exam(id),
  publish_at    timestamptz NOT NULL                          -- the announced minute
);
```

---

## 4. payment

```sql
CREATE TYPE obligation_kind   AS ENUM ('EXAM_FEE','OBJECTION_FEE');
CREATE TYPE obligation_status AS ENUM ('DUE','PAID','WAIVED','CANCELLED');
CREATE TABLE fee_obligation (
  id              uuid PRIMARY KEY,
  kind            obligation_kind NOT NULL,
  source_id       text NOT NULL,                              -- application id or objection id
  candidate_id    uuid NOT NULL,
  amount_paise    bigint NOT NULL CHECK (amount_paise >= 0),
  status          obligation_status NOT NULL,
  paid_order_id   uuid,
  version         bigint NOT NULL DEFAULT 1,
  UNIQUE (kind, source_id),                                   -- one obligation per application / objection
  CHECK ((status = 'PAID') = (paid_order_id IS NOT NULL))
);

CREATE TYPE order_status AS ENUM ('CREATED','PENDING','SUCCESS','FAILED');
CREATE TABLE payment_order (
  id              uuid PRIMARY KEY,                           -- sent to the gateway as idempotency key
  obligation_id   uuid NOT NULL REFERENCES fee_obligation(id),
  amount_paise    bigint NOT NULL,
  status          order_status NOT NULL,
  gateway_ref     text UNIQUE,
  created_at      timestamptz NOT NULL,
  expires_at      timestamptz NOT NULL,
  resolved_at     timestamptz,
  failure_reason  text,                                       -- FAILED only: GATEWAY_FAILED | EXPIRED | NO_ANSWER |
                                                              -- AMOUNT_MISMATCH (terminal: a later success is not counted)
  version         bigint NOT NULL DEFAULT 1                   -- PaymentReconciled aggregate version
);
-- D-10 / FR-PAY-003: at most one open order per obligation.
CREATE UNIQUE INDEX one_open_order ON payment_order (obligation_id)
  WHERE status IN ('CREATED','PENDING');                      -- INV 1

CREATE TABLE gateway_event (                                  -- raw, stored before processing (FR-PAY-005)
  gateway_event_id text PRIMARY KEY,                          -- INV 1: processed once
  order_id        uuid,
  kind            text NOT NULL,                              -- CALLBACK | STATUS_QUERY | REFUND_CALLBACK
  reported_status text NOT NULL,
  raw             jsonb NOT NULL,
  signature_ok    boolean NOT NULL,                           -- always true: a bad signature is answered 401 and not stored,
                                                              -- so a forged event id can never block the real one
  outcome         text,                                       -- CHARGED | DUPLICATE_CHARGE | FAILED | NO_CHANGE |
                                                              -- UNKNOWN_ORDER | AMOUNT_MISMATCH
  received_at     timestamptz NOT NULL,
  processed_at    timestamptz
);

CREATE TYPE ledger_kind AS ENUM ('CHARGE','DUPLICATE_CHARGE','MISMATCHED_CHARGE','REFUND');  -- MISMATCHED_CHARGE: never counted, refunded
CREATE TABLE ledger_entry (                                   -- append-only (trigger)
  id              uuid PRIMARY KEY,
  obligation_id   uuid NOT NULL REFERENCES fee_obligation(id),
  order_id        uuid REFERENCES payment_order(id),
  refund_id       uuid,
  kind            ledger_kind NOT NULL,
  amount_paise    bigint NOT NULL,                            -- +charge, -refund
  at              timestamptz NOT NULL,
  UNIQUE (order_id, kind)
);
CREATE UNIQUE INDEX one_charge_per_obligation ON ledger_entry (obligation_id)
  WHERE kind = 'CHARGE';                                      -- INV 1

CREATE TYPE refund_status AS ENUM ('REQUESTED','SENT','CONFIRMED','FAILED_RETRYABLE');
CREATE TABLE refund (
  id              uuid PRIMARY KEY,
  source_type     text NOT NULL,                              -- 'OBJECTION_UPHELD' | 'DUPLICATE_ORDER' | 'AMOUNT_MISMATCH'
  source_id       text NOT NULL,                              -- objection id or duplicate order id
  order_id        uuid NOT NULL REFERENCES payment_order(id),
  amount_paise    bigint NOT NULL,
  status          refund_status NOT NULL,
  gateway_refund_id text UNIQUE,
  attempts        int NOT NULL DEFAULT 0,
  UNIQUE (source_type, source_id)                             -- INV 1: refunded exactly once
);
CREATE UNIQUE INDEX one_refund_per_order ON refund (order_id);
```

**Resolving an order to SUCCESS** (callback, status query, or a late `FAILED → SUCCESS` per D-13) runs in one
transaction that starts with `SELECT … FROM fee_obligation WHERE id = $1 FOR UPDATE`. With the obligation locked it:
inserts the `gateway_event` (conflict = already processed, stop), moves the order to `SUCCESS`, then either inserts the
`CHARGE` ledger row and sets `paid_order_id` + `PAID` + `FeePaid` outbox row (first success), or inserts
`DUPLICATE_CHARGE` + a `refund(source_type='DUPLICATE_ORDER')` + `DuplicateChargeDetected` (any later success).
Status-query answers use `gateway_event_id = 'query:{orderId}:{status}'`, so the same answer is counted once however
often the query runs. A `FAILED` order still accepts a later `SUCCESS` (D-13); after a failure one more status query is
scheduled (`reconcile:order:{id}:late`) to catch it. A timeout is neither: the order stays `PENDING` and the
`QueryOrderStatus` job scheduled when the order was created asks the gateway, backing off, until it answers or the
order expires (then `FAILED`). **A success for a different amount than the order's** (only possible through a gateway fault: the checkout link
carries the amount signed with the gateway secret, so an edited amount is refused at checkout) fails the order for
good (`failure_reason = 'AMOUNT_MISMATCH'`), records a `MISMATCHED_CHARGE` for what was taken, requests a refund
(`source_type = 'AMOUNT_MISMATCH'`) and emits `PaymentAmountMismatch` (alert). The fee stays `DUE` and no order is
left open, so the candidate can pay again.

**Status queries** back off (2, 4, 8, 16 min, capped at 30 min and at the expiry time). Not found after expiry →
`FAILED` (`EXPIRED`). Still undecided or unanswered 2 h after expiry, or after 12 queries → `FAILED` (`NO_ANSWER`) with
an alert; the late check still catches a success.

**Refunds** run as scheduled jobs on the platform clock (`refund:{id}:{attempt}`): `SendRefund`, then
`QueryRefundStatus` while the gateway reports it `PENDING`, after 1 m, 5 m, 15 m, 1 h, 2 h, 4 h, 8 h, 12 h ×4, 8 h
(about 71 h). After that the refund stays `SENT` / `FAILED_RETRYABLE` and an alert is logged for finance.

The lock serialises concurrent callbacks for the same obligation so the outcome is decided by logic, and the unique
indexes above remain the backstop if that logic is ever wrong.

---

## 5. allocation

```sql
-- Projection of candidates (from ApplicationSubmitted + FeePaid/FeeWaived); allocation never reads application's DB.
CREATE TABLE alloc_candidate (
  candidate_id       uuid PRIMARY KEY,
  application_id     uuid NOT NULL UNIQUE,
  exam_id            text NOT NULL,
  submitted_at       timestamptz NOT NULL,
  district_prefs     text[] NOT NULL,
  needs_ground_floor boolean NOT NULL,                        -- true whenever needs_scribe (D-03)
  needs_scribe       boolean NOT NULL,
  fee_settled        boolean NOT NULL DEFAULT false           -- exam fee PAID or WAIVED (D-15): only these are eligible
);
CREATE INDEX alloc_candidate_eligible ON alloc_candidate (exam_id, submitted_at, application_id) WHERE fee_settled;
-- A fee event that arrived before its ApplicationSubmitted (two producers, either order); consumed on submission.
CREATE TABLE alloc_settled_fee (application_id uuid PRIMARY KEY);
-- Proximity policy versions (from ProximityPolicyPublished). A run uses the latest version.
CREATE TABLE alloc_proximity (
  version        int  NOT NULL,
  district_code  text NOT NULL,
  nearby         text[] NOT NULL,                             -- ordered
  PRIMARY KEY (version, district_code)
);
-- Capacity per centre-shift (from CentreShiftConfigured, newest version wins) and the seats claimed. INV 2.
CREATE TABLE seat_counter (
  centre_shift_id    text PRIMARY KEY,
  exam_id            text NOT NULL,
  district_code      text NOT NULL,
  centre_code        text NOT NULL,
  shift_id           text NOT NULL,
  status             text NOT NULL CHECK (status IN ('ACTIVE','CANCELLED')),
  cap_general        int NOT NULL,
  cap_ground_floor   int NOT NULL,
  cap_scribe         int NOT NULL,                            -- caps >= 0, cap_scribe <= cap_ground_floor
  used_general       int NOT NULL DEFAULT 0,
  used_ground_floor  int NOT NULL DEFAULT 0,                  -- includes scribe seats
  used_scribe        int NOT NULL DEFAULT 0,
  released_gf_to_general int NOT NULL DEFAULT 0,              -- D-03 step 3: set to cap_ground_floor - used_ground_floor
                                                              -- in the transaction where pass 2 starts
  config_version     bigint NOT NULL,                         -- CentreShiftConfigured version applied
  CHECK (used_scribe <= cap_scribe),
  CHECK (used_scribe <= used_ground_floor),
  CHECK (used_ground_floor + released_gf_to_general <= cap_ground_floor),
  CHECK (used_general <= cap_general + released_gf_to_general)
);
-- Every seat claim is an UPDATE of these counters in the same transaction as the allocation rows, so a claim that
-- would overfill fails in the database whatever the code does (FR-ALLOC-003). CANCELLED is final: allocation sets it
-- from CentreCancelled and a later CentreShiftConfigured never sets it back. Seats are claimed only in ACTIVE shifts
-- (a claim's UPDATE filters on status), and a run cannot be approved while it holds an active seat in a cancelled one.
-- After the relocation run, a cancelled shift's used_* counters are 0.

CREATE TABLE allocation_snapshot (
  id                 uuid PRIMARY KEY,                        -- = the run that froze it (a retry overwrites the same object)
  exam_id            text NOT NULL,
  frozen_at          timestamptz NOT NULL,
  proximity_version  int NOT NULL,
  candidate_count    int NOT NULL,
  centre_shift_count int NOT NULL,
  snapshot_hash      bytea NOT NULL,                          -- sha256 of the canonical bytes (before gzip)
  object_key         text NOT NULL,                           -- snapshots/{id}.json.gz in ph-allocation
  config_fingerprint text NOT NULL                            -- sha256 of every centre-shift's status and capacities;
                                                              -- checked before each chunk (a change fails the run)
);
CREATE TYPE run_type   AS ENUM ('BASE','DELTA');
CREATE TYPE run_status AS ENUM ('QUEUED','RUNNING','COMPUTED','FINALISED','FAILED');
CREATE TABLE allocation_run (
  id                 uuid PRIMARY KEY,
  exam_id            text NOT NULL,
  run_no             int  NOT NULL,                           -- 1, 2, ... per exam in request order
  type               run_type NOT NULL,
  snapshot_id        uuid REFERENCES allocation_snapshot(id), -- set when the worker freezes the input
  parent_run_id      uuid REFERENCES allocation_run(id),
  verify_of          uuid REFERENCES allocation_run(id),      -- verifyOnly: recompute that run's snapshot, write nothing
  algorithm_version  text NOT NULL,
  cause              jsonb NOT NULL,                          -- {"base":true}, {"resolveExceptions":true}, {"verify":id},
                                                              -- {"centreCancelled":{...,"eventId"}}, {"relocateCancelled":true}
  status             run_status NOT NULL,
  result_hash        bytea,                                   -- sha256 over the algorithm version and every placement
  total              int,                                     -- candidates in the snapshot
  written            int  NOT NULL DEFAULT 0,                 -- placements committed; a resumed worker starts here
  allocated_count    int,
  exception_count    int,
  summary            jsonb,                                   -- preference ranks, seat kinds, exception reasons
  publish_cursor     uuid,                                    -- last allocation id whose AllocationChanged is queued
  published_at       timestamptz,
  requested_by       text NOT NULL,
  approved_by        text,
  created_at         timestamptz NOT NULL,
  computed_at        timestamptz,
  finalised_at       timestamptz,
  error              text,                                    -- FAILED: CONFIG_CHANGED | CENTRE_INACTIVE |
                                                              -- CAPACITY_CHECK_FAILED | SEAT_CONFLICT |
                                                              -- RESULT_HASH_MISMATCH | DISCARDED, then details
  UNIQUE (exam_id, run_no),
  CHECK ((type = 'BASE') = (parent_run_id IS NULL)),
  CHECK (total IS NULL OR written <= total)
);
-- One base run per exam that has not failed (FR-ALLOC-007).
CREATE UNIQUE INDEX one_live_base_run ON allocation_run (exam_id)
  WHERE type = 'BASE' AND verify_of IS NULL AND status <> 'FAILED';
CREATE TYPE seat_kind AS ENUM ('GENERAL','GROUND_FLOOR','SCRIBE');
CREATE TABLE allocation (
  id                 uuid PRIMARY KEY,                        -- UUIDv7
  run_id             uuid NOT NULL REFERENCES allocation_run(id),
  candidate_id       uuid NOT NULL,
  exam_id            text NOT NULL,
  centre_shift_id    text NOT NULL REFERENCES seat_counter(centre_shift_id),
  seat_kind          seat_kind NOT NULL,
  allocation_version int  NOT NULL,                           -- 1, 2, ... per candidate
  active             boolean NOT NULL,
  from_released      boolean NOT NULL DEFAULT false,          -- resolution run took back a released ground-floor seat
  superseded_by_run  uuid REFERENCES allocation_run(id),      -- the relocation run that took this seat away (its
                                                              -- shift was cancelled); active again if that run is
                                                              -- discarded
  UNIQUE (candidate_id, exam_id, allocation_version)
);
CREATE UNIQUE INDEX one_active_seat ON allocation (candidate_id, exam_id) WHERE active;   -- INV 3
CREATE INDEX allocation_by_run ON allocation (run_id, id);    -- publishing in id order after approval
CREATE INDEX allocation_superseded_by_run ON allocation (superseded_by_run) WHERE superseded_by_run IS NOT NULL;
CREATE INDEX allocation_active_by_shift ON allocation (centre_shift_id) WHERE active;   -- a relocation run's candidates
-- A relocation run (Scenario 3, FR-ALLOC-008): in each chunk's transaction, the chunk's candidates' seats in cancelled
-- shifts become inactive with superseded_by_run set and those counters are decremented; then each candidate gets
-- version + 1, active in a free seat, or inactive in the old shift (a withdrawal, with an allocation_exception).
-- Nobody outside the cancelled shifts is in the snapshot, so no other row changes.

CREATE TABLE allocation_exception (
  candidate_id       uuid NOT NULL,
  run_id             uuid NOT NULL REFERENCES allocation_run(id),
  reason             text NOT NULL CHECK (reason IN ('NO_ACCESSIBLE_SEAT','NO_SEAT_IN_RANGE')),
  resolved_run_id    uuid REFERENCES allocation_run(id),      -- the resolution run that seated the candidate
  PRIMARY KEY (candidate_id, run_id)
);
```

A run (`services/allocation/src/runs.ts`): the worker freezes eligible candidates, active capacities and the latest
proximity policy in one repeatable-read transaction, writes the canonical bytes to object storage and their hash to
`allocation_snapshot`, computes every placement in memory (pure function, `allocate.ts`), then writes placements in
chunks of 5,000. Each chunk is one transaction: allocation rows, exceptions, seat counter claims and `written`. A worker
that dies resumes at `written` after recomputing the same placements from the stored snapshot (the result hash must
match). Approval sets `FINALISED` and queues `PublishAllocations`, which adds one `AllocationChanged` per seat in
batches that commit with `publish_cursor`.

**Resolving exceptions (FR-ALLOC-009).** After the base run is finalised, the controller requests a resolution run
(`type = 'DELTA'`, `parent_run_id` = the base run, algorithm `resolve-1`). Its snapshot is the unplaced candidates
(open exceptions of finalised runs, no active seat) and the seats still free per centre-shift. In base sort order,
accessibility candidates first, each takes the first free seat of the kind they need in the nearest district:
preferences, then one proximity hop away, two, and so on, then any district the policy does not reach (code order).
An accessibility candidate may take back a ground-floor seat the base run released, while general candidates have not
used it (`from_released`). Seats go in as the candidate's next `allocation_version`; the exception gets
`resolved_run_id`. Same chunking, resume, hashes, approval and publishing (reason `EXCEPTION_RESOLVED`) as a base run.

**A run that cannot finish** ends `FAILED` instead of staying `RUNNING`: a capacity or status change of any
centre-shift since the snapshot (`config_fingerprint`), a claim on an inactive centre-shift, or a seat check refusing a
claim. The controller can also discard a queued, running or computed run (`POST .../runs/{runId}/discard`); a worker
still writing stops at its next chunk (both take the run row lock first). Either way the run's seats, exceptions and
resolutions are removed, and the seat counters are recomputed from the active seats that remain, so a finalised run's
claims are kept and released ground-floor seats a resolution run took back are released again.

---

## 6. admitcard

Migrations: `services/admitcard/drizzle/0000_admitcard.sql`, `0001_stale_cards.sql`, `0002_card_reissue.sql`. Three
projections (one row per candidate, seat and centre-shift, each overwritten only by a newer version), the release
marker, the cards and the jobs.

Reissue (Scenario 5, `reissueCard` in `cards.ts`): in the same transaction as a projection change to a candidate's
photo, seat or printed data, and under the exam's card lock (the advisory lock `releaseCards` takes), the current card
is compared with the projections. If its photo version, allocation version, centre-shift or application version
differs, it becomes `SUPERSEDED` (`WITHDRAWN` when the seat is gone), its open job `CANCELLED`, and version + 1 is
inserted `QUEUED` with a `PRIORITY` job on `cards.priority`. A duplicate or older event finds the card matching and does
nothing.

```sql
-- Projections (events.md §6): printable data from ApplicationSubmitted, the seat from AllocationChanged, the venue
-- from CentreShiftConfigured. Owned copies; personal data stays in this database.
CREATE TABLE card_candidate (
  candidate_id       uuid PRIMARY KEY,
  application_id     uuid NOT NULL,
  exam_id            text NOT NULL,
  roll_no            text NOT NULL,
  printable          jsonb NOT NULL,                          -- fullName, dob, gender, guardianName, photoIdType, photoIdLast4
  needs_ground_floor boolean NOT NULL,
  needs_scribe       boolean NOT NULL,
  photo_key          text NOT NULL,                           -- in ph-application (read-only to admitcard)
  photo_version      int  NOT NULL,                           -- newer CandidatePhotoChanged wins
  signature_key      text NOT NULL,
  version            int  NOT NULL DEFAULT 1                  -- application aggregate version; ApplicationCorrected raises it
);
CREATE TABLE card_seat (
  candidate_id       uuid PRIMARY KEY,
  exam_id            text NOT NULL,
  allocation_version int  NOT NULL,                           -- newer AllocationChanged wins
  active             boolean NOT NULL,                        -- false: withdrawn, no card
  centre_shift_id    text,
  seat_kind          text
);
CREATE INDEX card_seat_exam ON card_seat (exam_id, candidate_id) WHERE active;
CREATE TABLE card_venue (
  centre_shift_id    text PRIMARY KEY,
  exam_id            text NOT NULL,
  centre_code        text NOT NULL,
  shift_id           text NOT NULL,
  venue              jsonb NOT NULL,                          -- name, address, startsAt, reportingAt, gateClosesAt
  version            bigint NOT NULL
);

-- The controller's release (FR-CARD-002). Once present, the gap checker keeps every seated candidate carded.
CREATE TABLE card_release (
  exam_id            text PRIMARY KEY,
  released_at        timestamptz NOT NULL,
  released_by        text NOT NULL
);

CREATE TYPE card_status AS ENUM ('PENDING','QUEUED','GENERATING','READY','FAILED','SUPERSEDED','WITHDRAWN');
CREATE TABLE admit_card (
  candidate_id       uuid NOT NULL,
  version            int  NOT NULL,
  exam_id            text NOT NULL,
  status             card_status NOT NULL,                    -- QUEUED -> GENERATING -> READY | FAILED
  allocation_version int  NOT NULL,                           -- the seat this version prints
  centre_shift_id    text NOT NULL,
  photo_version      int  NOT NULL,                           -- the photo printed
  candidate_version  int  NOT NULL DEFAULT 1,                 -- the application version printed (FR-CARD-001A)
  object_key         text,                                    -- cards/{candidateId}/v{version}.pdf (FR-CARD-004)
  sha256             bytea,                                   -- of the stored PDF
  qr_token_hash      bytea NOT NULL,                          -- sha256 of the signed QR token (never the token)
  attempts           int  NOT NULL DEFAULT 0,                 -- claims by a worker
  queued_at          timestamptz NOT NULL,                    -- also bumped when the gap checker resends the job
  started_at         timestamptz,
  generated_at       timestamptz,
  invalidated_at     timestamptz,
  invalid_reason     text,
  error              text,                                    -- why FAILED (bad photo, missing upload)
  PRIMARY KEY (candidate_id, version),
  CONSTRAINT ready_has_object CHECK (status <> 'READY' OR (object_key IS NOT NULL AND sha256 IS NOT NULL))
);
CREATE UNIQUE INDEX admit_card_qr ON admit_card (qr_token_hash);
CREATE UNIQUE INDEX one_current_card ON admit_card (candidate_id)
  WHERE status NOT IN ('SUPERSEDED','WITHDRAWN');             -- INV 8
CREATE UNIQUE INDEX one_object_per_card ON admit_card (object_key) WHERE object_key IS NOT NULL;
CREATE INDEX admit_card_exam_status ON admit_card (exam_id, status);

CREATE TYPE job_priority AS ENUM ('PRIORITY','BULK');
CREATE TABLE card_job (
  candidate_id       uuid NOT NULL,
  card_version       int  NOT NULL,
  priority           job_priority NOT NULL,
  enqueue_seq        bigserial,                               -- queue position = count ahead in same priority (Scenario 6)
  status             text NOT NULL CHECK (status IN ('QUEUED','DONE','FAILED','CANCELLED')),  -- CANCELLED: card superseded
  sends              int  NOT NULL DEFAULT 1,                 -- GenerateCard messages sent; the gap checker adds one per resend
  done_at            timestamptz,
  PRIMARY KEY (candidate_id, card_version)                    -- one job per (candidate, version): FR-CARD-002
);
```

---

## 7. scanning

Migration: `services/scanning/drizzle/0000_scanning.sql`. Attendance (FR-ATT, Scenario 16) and manual review
(FR-SCAN-006) come later.

```sql
CREATE TYPE session_status AS ENUM ('OPEN','COMMITTED');
CREATE TABLE upload_session (
  id             uuid PRIMARY KEY,
  hub_id         text NOT NULL,                               -- from the hub's session, never the request
  batch_id       text NOT NULL,
  exam_id        text NOT NULL,
  shift_id       text NOT NULL,
  manifest_count int  NOT NULL,
  manifest_hash  bytea NOT NULL,                              -- sha256 of the sorted manifest: same batch id, same sheets
  status         session_status NOT NULL,
  opened_at      timestamptz NOT NULL,
  committed_at   timestamptz,
  CONSTRAINT one_session_per_batch UNIQUE (hub_id, batch_id)  -- re-upload of a batch reopens the same session
);

-- EXPECTED until the sheet arrives; then RECEIVED (new sheet, ingest job queued), DUPLICATE (same sheet and checksum
-- already in, from another batch) or CONFLICT (same sheet, another checksum). The ingest worker moves RECEIVED to
-- ACCEPTED or QUARANTINED, and a QUARANTINED entry to ACCEPTED once a rescan of its sheet is accepted. A batch is
-- complete only when every entry's sheet is ACCEPTED (derived through sheet_id, so a DUPLICATE follows its sheet).
CREATE TYPE entry_status AS ENUM ('EXPECTED','RECEIVED','ACCEPTED','QUARANTINED','DUPLICATE','CONFLICT');
CREATE TABLE manifest_entry (
  session_id     uuid NOT NULL REFERENCES upload_session(id),
  sheet_key      text NOT NULL,                               -- '{exam}:{shift}:{roll}:{serial}'
  sha256         bytea NOT NULL,
  status         entry_status NOT NULL,
  sheet_id       uuid,                                        -- the logical sheet it delivered or met
  received_at    timestamptz,
  PRIMARY KEY (session_id, sheet_key),
  CONSTRAINT received_has_sheet CHECK (status = 'EXPECTED' OR (sheet_id IS NOT NULL AND received_at IS NOT NULL))
);
CREATE INDEX manifest_entry_sheet ON manifest_entry (sheet_id);

CREATE TYPE sheet_state AS ENUM ('RECEIVED','ACCEPTED','QUARANTINED');
CREATE TABLE answer_sheet (
  id             uuid PRIMARY KEY,
  exam_id        text NOT NULL,
  shift_id       text NOT NULL,
  roll_no        text NOT NULL,
  sheet_serial   text NOT NULL,
  sha256         bytea NOT NULL,
  object_key     text NOT NULL,                               -- sheets/{exam}/{shift}/{roll}/{serial}/{sha256}.png
  hub_id         text NOT NULL,
  batch_id       text NOT NULL,                               -- the batch that delivered the current scan
  state          sheet_state NOT NULL,
  scan_no        int  NOT NULL DEFAULT 1,                     -- 2, 3… after a rescan replaced a quarantined scan
  uploaded_at    timestamptz NOT NULL,
  ingested_at    timestamptz,
  readable       boolean,                                     -- false: kept, but the machine could not read it
  reason         text,                                        -- NO_OMR_DATA / ROLL_MISMATCH, or why QUARANTINED
  CONSTRAINT one_logical_sheet UNIQUE (exam_id, shift_id, roll_no, sheet_serial)  -- INV 4: no duplicate sheet
);
-- A rescan replaces a QUARANTINED sheet only (nothing was read from it); the replaced scan is kept here. A sheet that
-- is RECEIVED or ACCEPTED is never replaced: another image for it is a sheet_conflict.
CREATE TABLE sheet_scan_history (
  sheet_id       uuid NOT NULL REFERENCES answer_sheet(id),
  scan_no        int  NOT NULL,
  sha256         bytea NOT NULL,
  object_key     text NOT NULL,                               -- the old image stays in the store
  hub_id         text NOT NULL,
  batch_id       text NOT NULL,
  state          sheet_state NOT NULL,                        -- QUARANTINED
  reason         text,
  uploaded_at    timestamptz NOT NULL,
  replaced_at    timestamptz NOT NULL,
  PRIMARY KEY (sheet_id, scan_no)
);
CREATE TABLE sheet_conflict (                                 -- same key, different checksum: never overwrite
  sheet_id         uuid NOT NULL REFERENCES answer_sheet(id),
  other_sha256     bytea NOT NULL,
  other_object_key text NOT NULL,                             -- its own key (the checksum is in it)
  hub_id           text NOT NULL,
  batch_id         text NOT NULL,
  at               timestamptz NOT NULL,
  PRIMARY KEY (sheet_id, other_sha256)
);
CREATE TABLE sheet_response (                                 -- FR-SCAN-009; re-scoring never re-reads images
  sheet_id       uuid NOT NULL REFERENCES answer_sheet(id),
  q_no           smallint NOT NULL CHECK (q_no BETWEEN 1 AND 150),
  marked         text NOT NULL,                               -- '', 'A', 'AC', '?' (unreadable)
  PRIMARY KEY (sheet_id, q_no)
);
```

---

## 8. evaluation

Built with Scenario 10: candidates and sheets (projections), key versions, scoring runs and chunks, marks,
normalisation versions and the saga that ties a key publication to its normalisation.

```sql
-- Roll number to candidate (ApplicationSubmitted / ApplicationCorrected; newer aggregate versions win).
CREATE TABLE eval_candidate (
  candidate_id   uuid PRIMARY KEY,
  exam_id        text NOT NULL,
  roll_no        text NOT NULL,
  version        bigint NOT NULL,
  CONSTRAINT one_candidate_per_roll UNIQUE (exam_id, roll_no)
);

-- Projection of SheetAccepted; the responses travel in the event. NEEDS_REVIEW: not machine-readable, not scored
-- until manual review (Scenario 8).
CREATE TYPE eval_sheet_state AS ENUM ('SCORABLE','NEEDS_REVIEW');
CREATE TABLE eval_sheet (
  sheet_id       uuid PRIMARY KEY,
  exam_id        text NOT NULL,
  shift_id       text NOT NULL,
  roll_no        text NOT NULL,
  sha256         bytea NOT NULL,
  responses      text[] NOT NULL CHECK (cardinality(responses) = 150),   -- '', 'A', 'AC', '?'
  state          eval_sheet_state NOT NULL,
  version        bigint NOT NULL                              -- the scan number
);
CREATE UNIQUE INDEX one_sheet_per_roll ON eval_sheet (exam_id, shift_id, roll_no);

CREATE TYPE key_status AS ENUM ('PROVISIONAL','REVISED','FINAL');
CREATE TABLE key_version (                                    -- immutable once published (FR-KEY-004)
  id             uuid PRIMARY KEY,
  exam_id        text NOT NULL,
  shift_id       text NOT NULL,
  number         int  NOT NULL,
  status         key_status NOT NULL,
  reason         text NOT NULL,
  parent_id      uuid,                                        -- the version it revises
  publish_batch  uuid NOT NULL,                               -- FR-KEY-006: one publication commits all its shifts
  content_hash   bytea NOT NULL,
  published_by   text NOT NULL,
  published_at   timestamptz NOT NULL,
  CONSTRAINT key_number UNIQUE (exam_id, shift_id, number)
);
CREATE UNIQUE INDEX one_final_key ON key_version (exam_id, shift_id) WHERE status = 'FINAL';
CREATE TABLE key_question (
  key_version_id uuid NOT NULL REFERENCES key_version(id),
  q_no           smallint NOT NULL CHECK (q_no BETWEEN 1 AND 150),
  accepted       text[] NOT NULL,                             -- {'B'} or {'B','D'}; empty when dropped
  dropped        boolean NOT NULL DEFAULT false,
  PRIMARY KEY (key_version_id, q_no),
  CHECK (dropped OR cardinality(accepted) >= 1)
);

-- One run per key version: its shift's scorable sheets, cut into chunks by sheet id when the key is published.
-- saga_id: the key publication (or normalisation request) it belongs to.
CREATE TYPE run_status AS ENUM ('RUNNING','COMPLETED');
CREATE TABLE scoring_run (
  id             uuid PRIMARY KEY,
  exam_id        text NOT NULL,
  shift_id       text NOT NULL,
  key_version_id uuid NOT NULL REFERENCES key_version(id),
  saga_id        uuid NOT NULL,
  total_chunks   int  NOT NULL,
  status         run_status NOT NULL,
  sheet_count    int,                                         -- marks for this key when the run completed
  started_at     timestamptz NOT NULL,
  completed_at   timestamptz,
  CONSTRAINT one_run_per_key UNIQUE (key_version_id)
);
CREATE TYPE chunk_status AS ENUM ('PENDING','DONE');
CREATE TABLE scoring_chunk (                                  -- FR-SCORE-004: the run knows which chunks are done
  run_id         uuid NOT NULL REFERENCES scoring_run(id),
  chunk_no       int  NOT NULL,
  first_sheet    uuid,                                        -- inclusive sheet id range; both null for a shift with
  last_sheet     uuid,                                        -- no sheets yet (the chunk only closes the run)
  status         chunk_status NOT NULL,
  scored         int,
  completed_at   timestamptz,
  PRIMARY KEY (run_id, chunk_no)
);

-- Never updated: a new key version adds new marks; old ones stay for history (FR-SCORE-005).
CREATE TABLE mark (
  id             uuid PRIMARY KEY,
  sheet_id       uuid NOT NULL REFERENCES eval_sheet(sheet_id),
  sheet_sha256   bytea NOT NULL,                              -- INV 5: the image the mark came from
  key_version_id uuid NOT NULL REFERENCES key_version(id),    -- INV 5
  scoring_rule_version text NOT NULL,                         -- 'v1' (SRS 5.5)
  run_id         uuid NOT NULL REFERENCES scoring_run(id),
  raw_quarters   int  NOT NULL,                               -- exact: +4 correct, -1 wrong (37.75 = 151)
  correct        smallint NOT NULL,
  wrong          smallint NOT NULL,
  blank          smallint NOT NULL,                           -- includes unreadable ('?') marks
  dropped_awarded smallint NOT NULL,
  outcomes       text NOT NULL CHECK (length(outcomes) = 150),-- per question: C W B U(nreadable) D(ropped)
  scored_at      timestamptz NOT NULL,
  CONSTRAINT one_mark_per_key UNIQUE (sheet_id, key_version_id)  -- INV 4 / FR-SCORE-003
);
CREATE INDEX mark_run ON mark (run_id);

CREATE TABLE normalisation_version (                          -- FR-SCORE-009
  id             uuid PRIMARY KEY,
  exam_id        text NOT NULL,
  number         int  NOT NULL,
  key_versions   jsonb NOT NULL,                              -- {shiftId: keyVersionId}
  shift_stats    jsonb NOT NULL,                              -- {shiftId: {n, sumQuarters, sumSqQuarters, mean, sd, sdZero?}}
  overall_stats  jsonb NOT NULL,                              -- exact sums; mean and sd to 12 places
  rule_version   text NOT NULL,                               -- 'pop-sd/half-up/2dp'
  reason         text NOT NULL,
  saga_id        uuid NOT NULL,
  result_hash    bytea NOT NULL,                              -- sha256 of every (shift, roll, raw, normalised) line
  created_at     timestamptz NOT NULL,
  CONSTRAINT normalisation_number UNIQUE (exam_id, number)
);
CREATE TABLE normalised_mark (
  normalisation_version_id uuid NOT NULL REFERENCES normalisation_version(id),   -- INV 5
  mark_id        uuid NOT NULL REFERENCES mark(id),
  shift_id       text NOT NULL,
  roll_no        text NOT NULL,
  candidate_id   uuid,                                        -- null when the roll number has no application here
  raw_quarters   int  NOT NULL,
  normalised_hundredths bigint NOT NULL,                      -- rounded to 2 places, half-up (away from zero)
  wrong          smallint NOT NULL,                           -- merit tie-break
  PRIMARY KEY (normalisation_version_id, mark_id)
);
CREATE INDEX normalised_candidate ON normalised_mark (candidate_id);

-- NFR-MSG-008. KEY_PUBLISHED: RESCORING until every run it started is complete, then NORMALISING (one Normalise job),
-- then DONE. NORMALISE (on request): straight to NORMALISING. outcome: {normalisationVersionId, number}, or
-- {skipped: SHIFTS_WITHOUT_KEY, shifts} / {skipped: NO_MARKS} when it could not normalise.
CREATE TYPE saga_state AS ENUM ('RESCORING','NORMALISING','DONE');
CREATE TABLE saga (
  id             uuid PRIMARY KEY,
  type           text NOT NULL,                               -- KEY_PUBLISHED | NORMALISE
  exam_id        text NOT NULL,
  state          saga_state NOT NULL,
  reason         text NOT NULL,
  outcome        jsonb,
  created_at     timestamptz NOT NULL,
  updated_at     timestamptz NOT NULL
);
```

Designed, not built yet (objections: Scenario 9; manual review and the per-shift gate: Scenarios 8 and 15):

```sql
CREATE TYPE objection_status AS ENUM ('AWAITING_PAYMENT','PAID','UPHELD','REJECTED','CANCELLED');
CREATE TABLE objection (
  id             uuid PRIMARY KEY,
  candidate_id   uuid NOT NULL,
  shift_id       text NOT NULL,
  q_no           smallint NOT NULL,
  reason         text NOT NULL,
  status         objection_status NOT NULL,
  filed_at       timestamptz NOT NULL,
  UNIQUE (candidate_id, shift_id, q_no)                       -- FR-OBJ-001
);
CREATE TABLE objection_decision (
  shift_id       text NOT NULL,
  q_no           smallint NOT NULL,
  decision       text NOT NULL,                               -- UPHELD_ANSWER_CHANGED | UPHELD_OPTION_ADDED | UPHELD_DROPPED | REJECTED
  reason         text NOT NULL,
  decided_by     text NOT NULL,
  decided_at     timestamptz NOT NULL,
  resulting_key_version uuid REFERENCES key_version(id),
  PRIMARY KEY (shift_id, q_no)
);

-- Expected candidates per shift: one row per allocated candidate, updated from attendance and sheets.
-- This is what "every expected sheet has a terminal state" (FR-RES-003) and the per-shift normalisation gate
-- (FR-SCORE-007) are computed from. A present candidate with no sheet has no eval_sheet row, so it is tracked here.
CREATE TABLE eval_expected (
  exam_id        text NOT NULL,
  shift_id       text NOT NULL,
  roll_no        text NOT NULL,
  candidate_id   uuid NOT NULL,
  attendance     text NOT NULL DEFAULT 'UNKNOWN',             -- UNKNOWN | PRESENT | ABSENT | CONFLICT
  sheet_id       uuid REFERENCES eval_sheet(sheet_id),
  state          text NOT NULL DEFAULT 'AWAITING',            -- AWAITING | SCORED | ABSENT | NEEDS_REVIEW | MISSING_SHEET | UNRESOLVABLE
  board_decision jsonb,                                       -- {decidedBy, reason, at} for MISSING_SHEET / UNRESOLVABLE (D-06)
  PRIMARY KEY (exam_id, shift_id, roll_no),
  CHECK (state NOT IN ('MISSING_SHEET','UNRESOLVABLE') OR board_decision IS NOT NULL)
);
-- Terminal states: SCORED, ABSENT, MISSING_SHEET, UNRESOLVABLE. A shift's normalisation freezes only when every
-- PRESENT row is terminal and no row is CONFLICT or NEEDS_REVIEW.

CREATE TABLE review_task (
  id             uuid PRIMARY KEY,
  exam_id        text NOT NULL,
  shift_id       text NOT NULL,
  roll_no        text,                                        -- null when the roll number itself is unreadable
  sheet_id       uuid REFERENCES eval_sheet(sheet_id),        -- null for MISSING_SHEET tasks (present, no sheet)
  kind           text NOT NULL,                               -- UNREADABLE_ROLL | UNREADABLE_RESPONSES | CHECKSUM_CONFLICT | ATTENDANCE_CONFLICT | MISSING_SHEET
  status         text NOT NULL,                               -- OPEN | RESOLVED | TERMINAL
  assignee       text,
  outcome        jsonb,
  decided_by     text,
  reason         text,
  CHECK (sheet_id IS NOT NULL OR kind = 'MISSING_SHEET'),
  CHECK (sheet_id IS NOT NULL OR roll_no IS NOT NULL)
);
CREATE UNIQUE INDEX one_task_per_sheet_kind ON review_task (sheet_id, kind) WHERE sheet_id IS NOT NULL;
CREATE UNIQUE INDEX one_missing_task ON review_task (exam_id, shift_id, roll_no) WHERE kind = 'MISSING_SHEET';
```

---

## 9. results

```sql
-- Projections: candidate ranking inputs (dob, application id, post prefs) from application events;
-- posts/vacancies from catalog; normalised marks from the object referenced by NormalisationComputed.marksObjectKey (hash-checked);
-- MarkWithdrawn arrives only as part of a new NormalisationComputed version (withdrawn marks are excluded from it).
CREATE TABLE result_candidate (
  candidate_id   uuid PRIMARY KEY,
  application_id uuid NOT NULL,
  roll_no        text NOT NULL UNIQUE,
  dob            date NOT NULL,
  dob_hash       bytea NOT NULL,                              -- lookup key for public result check
  display_name   text NOT NULL,
  post_prefs     text[] NOT NULL
);

CREATE TYPE revision_status AS ENUM ('PREPARED','VERIFIED','SCHEDULED','PUBLISHED','SUPERSEDED','FAILED_VERIFICATION');
CREATE TABLE result_revision (
  id             uuid PRIMARY KEY,
  exam_id        text NOT NULL,
  number         int  NOT NULL,                               -- 1, 2, ...
  previous_id    uuid REFERENCES result_revision(id),
  reason         text NOT NULL,
  normalisation_version_id uuid NOT NULL,                     -- source version
  key_versions   jsonb NOT NULL,
  merit_hash     bytea NOT NULL,
  snapshot_key   text NOT NULL,                               -- results/{exam}/rev{n}.jsonl.gz
  publish_at     timestamptz NOT NULL,
  status         revision_status NOT NULL,
  verification   jsonb,                                       -- FR-RES-003 check results
  UNIQUE (exam_id, number)                                    -- INV 7
);
-- Trigger: once status = 'PUBLISHED', only status -> 'SUPERSEDED' is allowed; merit rows of a revision are insert-only.
CREATE TABLE merit_entry (
  revision_id    uuid NOT NULL REFERENCES result_revision(id),
  rank           int  NOT NULL,
  candidate_id   uuid NOT NULL,
  normalised     numeric(7,2) NOT NULL,
  raw            numeric(7,2) NOT NULL,
  wrong          smallint NOT NULL,
  dob            date NOT NULL,
  application_id uuid NOT NULL,
  mark_id        uuid NOT NULL,                               -- INV 5 trace
  PRIMARY KEY (revision_id, rank),
  UNIQUE (revision_id, candidate_id)
);
CREATE TABLE selection (
  revision_id    uuid NOT NULL REFERENCES result_revision(id),
  candidate_id   uuid NOT NULL,
  post_id        text NOT NULL,
  department_id  text NOT NULL,
  selection_token_hash bytea NOT NULL UNIQUE,                 -- public verify (FR-RES-011)
  PRIMARY KEY (revision_id, candidate_id)
);
CREATE TABLE revision_change (
  revision_id    uuid NOT NULL REFERENCES result_revision(id),
  candidate_id   uuid NOT NULL,
  before         jsonb,                                       -- {raw, normalised, rank, post}
  after          jsonb,
  causes         jsonb NOT NULL,                              -- [{type:'KEY', q:12, from:'B', to:'C'}, {type:'NORMALISATION', shift:'S2'}]
  PRIMARY KEY (revision_id, candidate_id)
);
```

---

## 10. notification

```sql
CREATE TABLE contact (                                        -- projection from application events
  candidate_id   uuid PRIMARY KEY,
  mobile_enc     bytea NOT NULL,
  whatsapp_capable boolean NOT NULL,
  primary_channel text NOT NULL                               -- assigned per D-01 plan
);
CREATE TABLE notification (                                   -- built (Scenario 3)
  id             text PRIMARY KEY,                            -- '{examId}:{candidateId}:{event}:{sourceVersion}'
                                                              -- (FR-NOT-003), e.g. '{exam}:{candidate}:AllocationChanged:2';
                                                              -- a version older than one already notified is skipped
  candidate_id   uuid NOT NULL,
  exam_id        text NOT NULL,
  type           text NOT NULL,                               -- SEAT_CHANGED | SEAT_WITHDRAWN (built);
                                                              -- CARD_READY | CARD_REISSUED | RESULT_PUBLISHED | ...
  source_version text NOT NULL,
  template_data  jsonb NOT NULL,
  channel        text NOT NULL DEFAULT 'LOG',                 -- LOG until the adapters below (Scenario 13)
  created_at     timestamptz NOT NULL
);
CREATE INDEX notification_candidate ON notification (candidate_id, created_at);
CREATE TABLE ops_alert (                                      -- built (Scenario 16): operator alerts, FR-SCAN-005
  id              uuid PRIMARY KEY,
  kind            text NOT NULL,                              -- SHEET_QUARANTINED
  hub_id          text NOT NULL,
  batch_id        text NOT NULL,
  status          text NOT NULL,                              -- OPEN while a sheet waits for a rescan; RESOLVED
  opened_at       timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL,
  resolved_at     timestamptz,
  acknowledged_by uuid,                                       -- cleared when a new sheet is added
  acknowledged_at timestamptz
);
CREATE UNIQUE INDEX ops_alert_source ON ops_alert (kind, hub_id, batch_id);   -- one alert per hub and batch
CREATE INDEX ops_alert_status ON ops_alert (status, opened_at);
CREATE TABLE ops_alert_sheet (                                -- one quarantined scan on an alert
  sheet_id       uuid NOT NULL,
  scan_no        int NOT NULL,                                -- a rescan quarantined again is its own row
  alert_id       uuid NOT NULL REFERENCES ops_alert(id),
  sheet_key      text NOT NULL,
  reason         text NOT NULL,                               -- CHECKSUM_MISMATCH | UNDECODABLE: …
  object_key     text NOT NULL,
  quarantined_at timestamptz NOT NULL,
  resolved_at    timestamptz,                                 -- a later scan of the sheet was accepted
  PRIMARY KEY (sheet_id, scan_no)                             -- a redelivered event adds nothing
);
CREATE INDEX ops_alert_sheet_alert ON ops_alert_sheet (alert_id);
CREATE TABLE sheet_cleared (                                  -- the latest accepted rescan of each such sheet, so a
  sheet_id   uuid PRIMARY KEY,                                -- quarantine arriving after it is filed resolved
  scan_no    int NOT NULL,
  cleared_at timestamptz NOT NULL
);
-- Not built yet (Scenario 13): contact, channel_delivery, delivery_receipt, department_*.
CREATE TYPE delivery_status AS ENUM ('QUEUED','SENDING','ACCEPTED','DELIVERED','PRESUMED_UNDELIVERED','REJECTED','FAILED_RETRYABLE');
CREATE TABLE channel_delivery (
  id             text PRIMARY KEY,                            -- '{notificationId}:{channel}' = vendor idempotency key
  notification_id text NOT NULL REFERENCES notification(id),
  channel        text NOT NULL CHECK (channel IN ('WHATSAPP','SMS')),
  status         delivery_status NOT NULL,
  vendor_msg_id  text UNIQUE,
  attempts       int NOT NULL DEFAULT 0,
  sending_at     timestamptz,
  receipt_deadline timestamptz,
  delivered_at   timestamptz,
  UNIQUE (notification_id, channel)                           -- INV 9
);
CREATE TABLE delivery_receipt (
  vendor         text NOT NULL,
  receipt_id     text NOT NULL,
  vendor_msg_id  text NOT NULL,
  status         text NOT NULL,
  reported_at    timestamptz NOT NULL,
  received_at    timestamptz NOT NULL,
  PRIMARY KEY (vendor, receipt_id)
);

CREATE TABLE department_delivery (
  id             uuid PRIMARY KEY,                            -- X-Delivery-Id
  department_id  text NOT NULL,
  revision_number int NOT NULL,
  body_key       text NOT NULL,                               -- signed body stored in object storage
  status         text NOT NULL,                               -- PENDING | DELIVERED | ACKED | GAVE_UP
  attempts       int  NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL,
  last_error     text,
  UNIQUE (department_id, revision_number)
);
CREATE TABLE department_ack (
  department_id  text NOT NULL,
  revision_number int NOT NULL,
  acked_at       timestamptz NOT NULL,
  via            text NOT NULL,                               -- WEBHOOK | PULL
  PRIMARY KEY (department_id, revision_number)
);
```

---

## 11. public-read

Serving data lives in **Redis**; a Postgres copy (`ph_public_read`) lets it reload Redis after a cache loss without
asking any other service.

| Redis key | Value | Fed by |
|---|---|---|
| `card:{candidateId}` | `{status, version, queuePos?, centre, shift}` | `CardJobQueued`, `AdmitCardReady`, `AdmitCardInvalidated` |
| `cardq:{priority}:head` | last completed `enqueue_seq` per priority | `AdmitCardReady` (queue position = own seq − head) |
| `qr:{tokenHash}` | `{valid, version, maskedName, centre, shift}` | `AdmitCardReady`, `AdmitCardInvalidated` |
| `res:{exam}:revs` | sorted set of revision numbers scored by `publish_at` epoch | `ResultRevisionPrepared` |
| `res:{exam}:r{n}:{rollNo}` | `{dobHash, normalised, raw, rank, post?, changes?}` | snapshot loaded on `ResultRevisionPrepared` |
| `sel:{tokenHash}` | `{valid, revision, post, maskedName}` | `ResultRevisionPublished` |

Built so far: the QR check (Scenario 5). `qr:{tokenHash}` is a cache-aside entry (10 s TTL) of the `rm_qr` row, dropped
by the projection when the token changes, in its transaction and again after commit; a Redis outage only means every check reads Postgres. Migration
`services/public-read/drizzle/0000_public_read.sql`:

```sql
CREATE TYPE qr_status AS ENUM ('VALID','SUPERSEDED','WITHDRAWN');
CREATE TABLE rm_qr (                                          -- FR-CARD-010 fields only: no photo, DOB or ID details
  token_hash   bytea PRIMARY KEY,                             -- sha256 of the token; the token is never stored
  candidate_id uuid NOT NULL,
  card_version int  NOT NULL,
  status       qr_status NOT NULL,                            -- invalid is final: never VALID again
  masked_name  text,                                          -- null until AdmitCardReady (an invalidation may come first)
  centre       text,
  shift        text,
  updated_at   timestamptz NOT NULL
);
CREATE INDEX rm_qr_candidate ON rm_qr (candidate_id, card_version);  -- a newer Ready retires older tokens
```

Planned for later scenarios:

```sql
CREATE TABLE rm_card   (candidate_id uuid PRIMARY KEY, body jsonb NOT NULL, version int NOT NULL);
CREATE TABLE rm_result (exam_id text, revision int, roll_no text, body jsonb NOT NULL,
                        PRIMARY KEY (exam_id, revision, roll_no));
CREATE TABLE rm_revision (exam_id text, revision int, publish_at timestamptz NOT NULL,
                          PRIMARY KEY (exam_id, revision));
```

---

## 12. history

```sql
CREATE TABLE event_log (                                      -- every event from ph.events, append-only
  event_id       uuid PRIMARY KEY,                            -- duplicates ignored
  event_type     text NOT NULL,
  schema_version text NOT NULL,
  producer       text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id   text NOT NULL,
  aggregate_version bigint NOT NULL,
  trace_id       text NOT NULL,
  causation_id   uuid,
  occurred_at    timestamptz NOT NULL,
  received_seq   bigserial UNIQUE,                            -- replay cursor
  envelope       jsonb NOT NULL
);
CREATE INDEX event_log_trace ON event_log (trace_id);
CREATE INDEX event_log_type  ON event_log (event_type, received_seq);
```

---

## 13. Object storage keys

| Bucket | Key | Writer | Readers (read-only grant) |
|---|---|---|---|
| ph-application | `incoming/{uploadId}` (browser uploads, presigned), then after verification the service writes `photos/{applicationId}/v{n}.{jpg\|png}`, `signatures/{applicationId}/v{n}.{jpg\|png}`, `docs/{applicationId}/{type}/v{n}` (never presigned for upload, so a verified file cannot change) | application | admitcard (photos, signatures) |
| ph-cards | `cards/{candidateId}/v{version}.pdf` | admitcard | — (presigned to owner) |
| ph-scanning | `sheets/{exam}/{shift}/{roll}/{serial}/{sha256}.png` (a quarantined or conflicting scan keeps its own key; the checksum is in it) | scanning | evaluation reviewers via presigned URL for assigned tasks |
| ph-allocation | `snapshots/{snapshotId}.json.gz`, `runs/{runId}.jsonl.gz` | allocation | — |
| ph-evaluation | `normalised/{exam}/n{number}.jsonl.gz` (marks referenced by `NormalisationComputed`) | evaluation | results |
| ph-results | `results/{exam}/rev{n}.jsonl.gz` | results | public-read (result snapshots), notification (selection lists) |
| ph-notification | `dept/{dept}/rev{n}.json` (signed department bodies) | notification | — |

Credentials per service and these grants are declared in `infra/seaweedfs/s3.json`. The buckets are created by
`infra/seaweedfs/create-buckets.sh` (the `objectstore-init` container, idempotent). Bucket names come from
`S3_BUCKET_*` variables, so a later move to Amazon S3 (where names are global) needs no code change.

## 14. Projections: what each service copies from events

| Service | Copies | From events |
|---|---|---|
| application | seat and shift start (photo cutoff) | `AllocationChanged`, `CentreShiftConfigured` |
| payment | application id, candidate, waiver claim | `ApplicationSubmitted` |
| allocation | submitted_at, district prefs, accessibility, fee settled; capacities; proximity policy | `ApplicationSubmitted` (`ApplicationCorrected` later), `FeePaid/FeeWaived` (exam fee), `CentreShiftConfigured`, `ProximityPolicyPublished`, `CentreCancelled` |
| admitcard | printable fields, photo key/version; allocation; venue | `ApplicationSubmitted/Corrected`, `CandidatePhotoChanged`, `AllocationChanged`, `CentreShiftConfigured` |
| scanning | expected roll numbers per shift | `AllocationChanged` |
| evaluation | sheets + responses; attendance; candidate per roll | `SheetAccepted`, `SheetFlagged`, `AttendanceRecorded`, `AllocationChanged` |
| results | dob, application id, name, post prefs; posts; normalised marks | `ApplicationSubmitted/Corrected`, `PostConfigured`, `NormalisationComputed` (marks read from `marksObjectKey`) |
| notification | seat changes and withdrawals (built); quarantined sheets per hub and batch, and their rescans (built); mobile, WhatsApp flag; department endpoints (later) | `AllocationChanged`, `SheetQuarantined`, `SheetQuarantineCleared` (built); `ApplicationSubmitted/Corrected`, `DepartmentConfigured` (later) |
| public-read | see §11: QR token status, masked name, centre, shift (built); card status, results, selections (later) | `AdmitCardReady`, `AdmitCardInvalidated`; later `CardJobQueued`, result and selection events |
