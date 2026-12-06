# ParikshaHub — Operations

> Status: **deployed setup designed (step 1)**: everything in containers on one EC2 instance. Admit-card release and result-day plans, measured numbers,
> monitoring and alerts are filled in as the system is built and load-tested. Decision record: ADR-010 in
> [solution.md](solution.md#adr-010-deployment-everything-in-containers-on-one-ec2-instance).

## 1. Deployed setup (public demo on one AWS EC2 instance)

### 1.1 Shape

Everything runs as containers on one instance, from the same compose file the reviewer runs locally plus a small
override. No managed AWS data services are used.

| Piece | Resource | Notes |
|---|---|---|
| Host | 1 × EC2 `t4g.medium` (ARM64, 2 vCPU, 4 GB), Amazon Linux 2023, Docker + Compose plugin | 4 GB is the minimum: Postgres, SeaweedFS, RabbitMQ, Redis and 4 Node containers share it. `t3.medium` (x86, 4 GB) is the alternative |
| Disk | 30 GB gp3 EBS root volume | Holds Docker volumes for Postgres, SeaweedFS, RabbitMQ, Redis and the nightly dumps |
| Public address | Elastic IP; DNS name (own domain, or `<ip-with-dashes>.sslip.io`) | Two names: `<host>` (app) and `files.<host>` (presigned object downloads) |
| Firewall | Security group: 80, 443 from anywhere; 22 from the operator's IP only | Postgres, RabbitMQ, Redis and SeaweedFS ports are not published on the demo |
| TLS | Caddy container, automatic Let's Encrypt certificates | `deploy/aws/Caddyfile` |
| Secrets | Root-only `.env` on the instance, generated at deploy (optionally pulled from SSM Parameter Store) | Never committed |
| Backups | Daily EBS snapshot (Data Lifecycle Manager, keep 7) + nightly `pg_dump` per service database (`deploy/aws/backup-db.sh`, keep 7) | Restore a single service database from its dump, or the whole disk from a snapshot |
| Logs | Container JSON logs with `trace_id`; `docker compose logs` | Log rotation via Docker `max-size` |

### 1.2 Containers on the instance

| Container | `PH_COMPONENTS` | Memory limit |
|---|---|---|
| caddy | — | 64 MB |
| edge | `gateway,public-read,history` | 384 MB |
| core | `application,catalog,payment,allocation,admitcard,scanning,evaluation,results,notification` | 768 MB |
| workers | `payment-reconciler,allocation-worker,card-worker,ingest-worker,scoring-worker,sms-sender,whatsapp-sender,department-deliverer` | 768 MB |
| simulators | `sim-payment,sim-sms,sim-whatsapp,sim-hub,sim-department` | 192 MB |
| postgres | — | 512 MB (`shared_buffers=128MB`) |
| objectstore (SeaweedFS) | — | 256 MB |
| rabbitmq | — | 384 MB (memory watermark 0.6) |
| redis | — | 128 MB |

Total limits ≈ 3.4 GB of the 4 GB, leaving room for the OS and Docker. The same app image runs every app container;
only `PH_COMPONENTS` and env differ. Locally each component runs in its own container instead, which is what the
brief's "scale, stop, kill or restart any single component" demonstrations use.

### 1.3 Configuration (all from environment)

| Variable | Local | Demo instance |
|---|---|---|
| `NODE_ENV` | `development` (set in compose; the image defaults to `production`) | `development` on the demo, set explicitly: `production` refuses `TEST_CONTROL_ENABLED=true` and demo logins, both of which the demo needs. `production` in real production |
| `DATABASE_URL_<SERVICE>` | `postgres://ph_<svc>:…@postgres:5432/ph_<svc>` | same, generated passwords |
| `DB_SCHEMA_<SERVICE>` | `public` | `public` |
| `AMQP_URL` | `amqp://ph:…@rabbitmq:5672` | same, generated password |
| `REDIS_URL` | `redis://redis:6379` | same |
| `S3_ENDPOINT` | `http://objectstore:8333` | same |
| `S3_PUBLIC_ENDPOINT` | `http://localhost:8333` | `https://files.<host>` |
| `S3_REGION` / `S3_FORCE_PATH_STYLE` | `us-east-1` / `true` | same |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | per-service SeaweedFS identity | per-service identity, generated secrets |
| `PUBLIC_BASE_URL` | `http://localhost:8080` | `https://<host>` |
| `TEST_CONTROL_ENABLED` | `true` | `true` on the demo (admin-only, audited); `false` in real production |
| `*_SECRET` (HMAC, QR signing, field encryption key) | demo values in `.env.example` | generated per deploy |
| `DEPLOYED` | `false` | `true` on every container: each service refuses to start with a local default secret or key (`INTERNAL_IDENTITY_SECRET`, `GATEWAY_SIM_SECRET`, `MOBILE_ENCRYPTION_KEY`, `FIELD_ENCRYPTION_KEY`, `S3_SECRET_KEY`, `DEMO_PASSWORD`), since those are public in the repository |
| `INTERNAL_IDENTITY_SECRET` | demo value | generated per deploy; the gateway signs the caller's identity with it and services verify it |
| `PH_COMPONENTS` | one component per container | the bundle's components, e.g. `gateway,public-read,history` |
| `PORT`, `PORT_<COMPONENT>` | per container | `PORT_<COMPONENT>` gives each component of a bundle its own port |
| `SESSION_TTL_MINUTES` | `60` | `60` |
| `RATE_LIMIT_PER_MINUTE` / `LOGIN_RATE_LIMIT_PER_MINUTE` | `600` / `10` per client address | same |
| `PUBLIC_CHECK_RATE_LIMIT_PER_MINUTE` (gateway) | `30` QR checks per client address, on top of the API-wide limit | same |
| `QR_CACHE_TTL_SECONDS` (public-read) | `10`: how long a QR answer is cached in Redis (the projection also drops it on every change) | same |
| `TRUST_PROXY` | `false` | `true`: one trusted hop (Caddy), so the client address is the `X-Forwarded-For` entry Caddy appended, never one the client sent. Also refuses the local default `INTERNAL_IDENTITY_SECRET` and `DEMO_PASSWORD`. Only Caddy publishes a port; the gateway is not reachable from outside |
| `SEED_DEMO_USERS` / `DEMO_PASSWORD` | `true` / `parikshahub-demo` | `true` / generated, shared with reviewers; refused with `NODE_ENV=production`. Changing `DEMO_PASSWORD` and restarting the gateway rotates every demo login |
| `<SERVICE>_URL`, `SIMULATOR_URL_<NAME>` | `http://<service>:<port>` | same |
| `S3_BUCKET_APPLICATION` | `ph-application` (buckets created by the `objectstore-init` container) | same |
| `MOBILE_ENCRYPTION_KEY` / `FIELD_ENCRYPTION_KEY` | 32-byte demo keys (64 hex characters) in compose | generated per deploy. The mobile key is shared with notification (events.md `mobileEnc`); the field key (government ID numbers) stays in application |
| `EXAM_ID` / `SEED_DEMO_EXAM` | `EXAM-2026` / `true` (window 1 Nov 2026 to 15 Jan 2027 23:59:59 IST, corrections to 25 Jan) | same |
| `GATEWAY_SIM_SECRET` | demo value | generated per deploy; HMAC key of payment callbacks (shared by payment and the gateway simulator) |
| `PAYMENT_GATEWAY_URL` / `PAYMENT_GATEWAY_PUBLIC_URL` | `http://sim-payment-gateway:8090` / `http://localhost:8090` | same / `https://<host>/sim/payment` |
| `PAYMENT_CALLBACK_URL` (simulator) | `http://gateway:8080/api/v1/callbacks/payment` | same |
| `EXAM_FEE_PAISE` / `FEE_WAIVER_CATEGORIES` | `50000` / `SC,ST` | same |
| `ORDER_TTL_MINUTES` / `STATUS_CHECK_AFTER_SECONDS` / `LATE_CHECK_AFTER_MINUTES` | `30` / `120` / `120` (platform clock) | same |
| `SEED_DEMO_CATALOG` (catalog) | `true`: 30 districts, 450 centres, 3 shifts, 200 to 1,200 seats per centre-shift, 30 ground-floor seats of which 10 scribe slots, proximity policy v1 | same |
| `NOTIFICATION_QUEUE` (notification) | `notification.events` | same |
| `S3_BUCKET_ALLOCATION` / `ALLOCATION_CHUNK_SIZE` (allocation-worker) | `ph-allocation` / `5000` placements per transaction | same |
| `WEB_DIST` (gateway) | `/app/web` (the built `apps/web`, copied into the image): served on the API's origin with deep links to `index.html` and a strict CSP; unset = API only | same; Caddy forwards everything to the gateway and adds `Strict-Transport-Security` and `Permissions-Policy` (`deploy/aws/Caddyfile`) |
| `SIM_TIMEOUT_MS` | `5000`: how long the simulator holds a "timed out" checkout before answering 504 | same |
| `WEB_CONNECT_SRC` (gateway) | `http://localhost:8333` (`S3_PUBLIC_ENDPOINT`): extra origins, comma-separated, the web app may call (the CSP `connect-src`); the browser uploads photos and documents straight to presigned URLs there | `https://files.<host>` |
| `SIM_RETURN_URL` (payment simulator) | `http://localhost:8080/me/fees`: the checkout page links the browser back here with `?orderId=` after paying; unset = JSON only | `https://<host>/me/fees` |

Start-up validates every variable with zod and refuses to start on a missing or malformed value.

Presigned URLs are signed for `S3_PUBLIC_ENDPOINT`. Caddy forwards `files.<host>` to SeaweedFS with the original
`Host` header, so the signature SeaweedFS checks matches the one the browser was given.

The web app uploads photos and documents from the browser straight to those presigned URLs, so two things must
hold: the page's CSP allows the object store's origin (`WEB_CONNECT_SRC`; the gateway logs a warning at start-up
when `WEB_DIST` is set and it is empty), and the object store answers cross-origin requests from the app's origin.
SeaweedFS allows any origin by default, which the local stack and the demo rely on. An S3 bucket in production needs
an explicit CORS rule: allow `PUT` with the `Content-Type` header from the app's origin only.

### 1.4 Health

- `GET /healthz` on every component: the process is up.
- `GET /readyz`: its DB pool, broker channel and Redis answer within 1 s. Workers also report consumer count.
- Each bundle's Docker health check hits `/readyz` of every component it runs; `restart: unless-stopped` plus
  `depends_on: condition: service_healthy` order the start.

### 1.5 Deploy steps (summary)

1. Launch the EC2 instance (30 GB gp3) with an Elastic IP; install Docker and the Compose plugin; point DNS for
   `<host>` and `files.<host>` at the Elastic IP.
2. Clone the repository; generate `.env` (`deploy/aws/make-env.sh`, added with the services).
3. `docker compose -f docker-compose.yml -f deploy/aws/compose.aws.yml up -d --build` (the override, added with the
   services, swaps in the bundled app containers, Caddy and memory limits, and stops publishing data-store ports).
   Migrations run per service on start; the seeder loads demo data and one login per role.
4. Create the Data Lifecycle Manager policy for daily snapshots, and a cron entry for `deploy/aws/backup-db.sh`.

### 1.6 Restore

- One service database: `gunzip -c backups/<date>/ph_<svc>.sql.gz | docker compose exec -T postgres psql -U ph_root -d ph_<svc>`
  after recreating that database (its events are still in other services' inboxes and in `history`, so read models
  can be rebuilt afterwards).
- Whole instance: create a volume from the latest snapshot, attach, and start the stack. Data since the snapshot is
  lost (RPO up to 24 h on the demo; NFR-AVL-002's RPO 0 applies to a production setup, §6).

### 1.7 Rough monthly cost (demo)

Approximate on-demand prices; check the AWS pricing pages for the chosen region before relying on them.

| Item | Approx. per month |
|---|---|
| EC2 `t4g.medium` (≈ $0.034/h) | ≈ $25 |
| EBS 30 GB gp3 | ≈ $2.5 |
| EBS snapshots (incremental, 7 kept) | ≈ $1 |
| Public IPv4 address (≈ $0.005/h) | ≈ $3.6 |
| Data transfer out (demo traffic) | < $1 |
| **Total** | **≈ $33** |

New AWS accounts on the free plan receive up to $200 of credits valid for 6 months
([AWS announcement](https://aws.amazon.com/about-aws/whats-new/2025/07/aws-free-tier-credits-month-free-plan)),
which covers this demo for the review period. A budget alarm at $20 is set on the account.

### 1.8 What the demo deliberately is not

- Not highly available: one instance; data durability is the EBS volume plus snapshots and dumps.
- Not sized for the brief's full load. Full-scale scenario runs and the result-lookup load test run locally; section 3
  extrapolates to the production shape.
- No real payment, SMS, WhatsApp, hub or department integration: the simulators run on the instance.

## 2. Seat allocation (Scenario 2)

1. The catalog seeds and publishes the centres; allocation projects them (`GET /api/v1/admin/allocation/seats`).
2. The controller requests a base run: `POST /api/v1/admin/allocation/runs {"examId":"EXAM-2026"}`, then polls
   `GET /api/v1/admin/allocation/runs/{runId}` (`written` / `total` show progress) until `COMPUTED`.
3. Check `summary` and `GET /api/v1/admin/allocation/exceptions`, then approve:
   `POST /api/v1/admin/allocation/runs/{runId}/approve`. Only then are the `AllocationChanged` events sent.
4. Resolve the exceptions: `POST /api/v1/admin/allocation/runs {"examId":..., "resolveExceptions": true}` seats each
   unplaced candidate in the nearest free seat (proximity hops from their preferences); approve it the same way.
5. `{"examId":..., "verifyOnly": true}` later recomputes the finalised snapshot and must give the same result hash
   (`"runId"` names a resolution run to verify instead of the base run).

If the worker dies mid-run, the job is redelivered and resumes after the last committed chunk; nothing to do by hand.
A run that cannot finish ends `FAILED` with a reason code in `error` and its claims rolled back: `CONFIG_CHANGED`
(a centre-shift's capacity or status changed after the snapshot), `CENTRE_INACTIVE`, `CAPACITY_CHECK_FAILED`,
`SEAT_CONFLICT`. Request a new run. A run stuck for any other reason (e.g. its job dead-lettered) can be discarded by
the controller: `POST /api/v1/admin/allocation/runs/{runId}/discard` (not a finalised run).

The base run's exceptions are a property of the demo data, not of the algorithm: the load generator skews demand
towards city districts (some first preferences ask for twice their seats), so 3,222 candidates find no seat in their
three preferences or the districts next to them, although the demo has 9.4 lakh seats for 9 lakh candidates. The
resolution run seats them further away.

Measured on a laptop (Windows, Docker Desktop, the whole stack running), 9 lakh candidates against the demo catalog
(9.4 lakh seats), through the API: snapshot 16 s, compute 2 s, chunked writes 54 s, so the run is `COMPUTED` in 74 s
against the 10-minute budget; after approval the 8.97 lakh `AllocationChanged` events are in the outbox 89 s later.
The worker peaked at 463 MB (`NODE_OPTIONS=--max-old-space-size=512`, inside the 768 MB workers budget). Base result:
8,96,778 seated (87.5% first preference, 1.9% a nearby district), every accessibility candidate seated, 3,222 listed as
`NO_SEAT_IN_RANGE`. The resolution run then seats all 3,222 (2,181 two proximity hops away, 1,041 three) in 2.2 s of
work; it starts once the relay has drained the base run's events (95 s from request to `COMPUTED` in this run). End
state: all 9,00,000 candidates seated, no centre-shift over capacity. The run alone, without the stack: `ALLOC_LOAD=900000 pnpm exec vitest run --project integration
scale` (about 71 s). On the stack, load 9 lakh candidates with
`docker compose exec allocation node node_modules/@ph/allocation/dist/load-cli.js --candidates 900000` (local only; it refuses
`DEPLOYED=true`) and request a run as above.

### 2.1 Centre cancellation (Scenario 3)

1. A board administrator cancels the centre, or some of its shifts:
   `POST /api/v1/admin/centres/{centreCode}/cancel {"shiftIds":["S2"],"reason":"…"}` (omit `shiftIds` for every
   shift). Cancel when it takes effect: `effectiveAt` may record an earlier time, never a later one (422). The answer lists the shifts it `cancelled` and those `alreadyCancelled`; a repeat cancels and emits nothing.
   A shift whose start time has passed is refused (`409 SHIFT_STARTED`).
2. Allocation marks the shifts `CANCELLED` (no new seats there, ever) and queues a relocation run by itself
   (`algorithmVersion` `relocate-1`, requested by `system:CentreCancelled`). It moves only the candidates seated in
   cancelled shifts, in base order with accessibility candidates first, to the first free seat in D-16 order: the same
   shift in the same district, other shifts there, their other preferences, then nearby districts (by proximity
   hops), and last any district the proximity policy does not reach, in code order, rather than leave a candidate
   without a seat while one is free anywhere. A relocation run with nobody left to move (another run already covered
   the cancellation) is finalised by itself (`approvedBy: system:nothing-to-move`).
3. The controller reviews `GET /api/v1/admin/allocation/runs/{runId}/changes` (one row per moved candidate: the
   cancelled seat and the new one, or none) and the run's `summary.byStep`, then approves it as any run. A candidate
   with no free seat anywhere is withdrawn and listed in `GET /api/v1/admin/allocation/exceptions`; a later resolution
   run seats them when seats free up.
4. On approval each moved candidate gets `AllocationChanged` (`reason: CENTRE_CANCELLED`, version + 1): admitcard
   supersedes the old card (the public QR check shows it invalid) and draws the new one on `cards.priority`;
   notification records one notice per candidate per version (a log sink until Scenario 13).

If the relocation run is discarded, the cancelled seats are given back to their candidates; ask for a new one with
`POST /api/v1/admin/allocation/runs {"examId":…, "relocateCancelled":true}`. A run computed before a cancellation that
still seats someone in the cancelled shift (a base or resolution run waiting for approval) is refused at approval
(`409 CENTRE_CANCELLED`): discard it and run it again. A cancellation while a run is writing fails that run
(`CONFIG_CHANGED`), as before. The approval and the cancellation take the same exam lock, so an approval racing a
cancellation either sees the shift cancelled and is refused, or commits first and the relocation run moves its seats.

Order of runs: a relocation run takes the cancelled seats away when it is computed (they come back if it is
discarded), so a second cancellation before the first relocation run is approved moves only the second shift's
candidates; approve both. A resolution run waiting for approval when a cancellation arrives is left alone: the
relocation run uses only the seats it leaves free, and if it seated someone in the cancelled shift it is refused at
approval.

Measured on a laptop (Windows, Docker Desktop, the whole stack), sample size only (never 900 or 9 lakh):

| Sample | What | Result |
|---|---|---|
| 30 seated in the cancelled shift, 30 elsewhere (`relocation.int.test.ts`) | moved / other rows changed | 30 / 0; 28 new seats by D-16 step (11 same shift, 9 other shift, 4 other preference, 4 nearby), 2 withdrawn as exceptions |
| e2e on the stack (`scenario3-cancel.e2e.test.ts`; the stack's sample seats 1 candidate in the cancelled shift) | cancel → relocation run `COMPUTED` | 0.56 s; 1 moved, every other seat counter unchanged |
| e2e on the stack | cancel → approval → old QR invalid → new card `READY` (priority) → one notification | 1.24 s from the cancel |

For 900 candidates the relocation run is the same work as the sample: the snapshot reads only the cancelled shifts'
seats, the compute is candidates × centre-shifts (900 × 1,350, well under a second), and 900 rows are written in one
chunk. The 900 reissued cards then go through `cards.priority` (about 0.1 s each on one worker, so a few minutes,
ahead of any bulk backlog).

## 3. Admit-card release

1. The controller releases: `POST /api/v1/admin/admit-cards/release {"examId":"EXAM-2026"}` (202, idempotent; a second
   call keeps the first release time). Board administrators get 403.
2. The gap checker in `admitcard` queues one `GenerateCard` job on `cards.bulk` for every seated candidate without a
   current card, in batches of 5,000 (one transaction each: `admit_card` QUEUED, `card_job`, outbox). It runs right
   after the release and then every `CARD_RECONCILE_INTERVAL_MS` (1 min), so a candidate seated after the release (a
   resolution run) is carded too.
3. Watch progress: `GET /api/v1/admin/admit-cards?examId=EXAM-2026` gives `seated` and the cards by status. Done when
   `cards.READY` equals `seated`.
4. Candidates see `GET /api/v1/me/admit-card` and download with `POST /api/v1/me/admit-card/download`, a presigned
   link to their own PDF that lives 5 minutes. The candidate always comes from the session (no id in the request).

**A card worker killed halfway (Scenario 4).** Nothing to do by hand. The worker acks a job only after the PDF is at
`cards/{candidateId}/v{n}.pdf` and the `READY` row (with the PDF's sha256 and the `AdmitCardReady` event) has
committed. A killed worker's unacked jobs go back to the queue; the next worker overwrites the same key with the same
bytes (the PDF is deterministic) and commits `READY` once. A job for a card already `READY` is acked and skipped, so a
duplicate never writes a second object or a second event. If a job is lost (say, a queue purged), the gap checker sees
a card still `QUEUED` or `GENERATING` for `CARD_STALE_AFTER_MS` (10 min) while both card queues are empty, and resends
it. Try it: `docker compose kill card-worker` during a release, then `docker compose up -d card-worker`; the progress
count still ends at `READY = seated` with no `FAILED`.

Inputs that may still arrive are retried: a projection that lags (candidate or venue not known yet), a photo or
signature not readable yet, or any object-store error goes back through the retry ladder (5 s, 30 s, 5 min). A card
whose photo is still missing on the last delivery, or cannot be decoded at all, ends `FAILED` with the reason in
`admit_card.error` and its job closed `FAILED`; `GET /api/v1/admin/admit-cards` reports `failed`. It waits for a new
photo (Scenario 5). A job dead-lettered for any other error leaves the card `GENERATING`, and the gap checker resends
it after `CARD_STALE_AFTER_MS`.

**A photo change, reallocation or correction after the card (Scenario 5).** Nothing to do by hand. The candidate
changes their photo with `PUT /api/v1/me/application/photo` until `photo_cutoff_hours` (48) before their shift; after
that it answers 423 `PHOTO_CUTOFF_PASSED`. In the same transaction as admitcard's projection of the change, the current
card becomes `SUPERSEDED` (`WITHDRAWN` if the seat is gone), its open job `CANCELLED`, `AdmitCardInvalidated` is
written, and the next version is queued `PRIORITY` on `cards.priority`. card-worker consumes that queue on its own
channel, so a reissue does not wait behind the bulk backlog. public-read marks the old token invalid and drops its cache
entry; the public check (`GET /api/v1/public/qr/{token}`) then answers `valid: false`. A seat at a venue admitcard does
not know yet is superseded at once and carded by the gap checker when the venue arrives, still on `cards.priority`.
A seated candidate whose shift time application has not projected yet gets 503 `CUTOFF_UNKNOWN` (retry shortly), never
an unchecked change. A release batch and a reissue take the exam's card lock before reading cards, so a card a batch
commits from an older photo is superseded by the reissue that waited for it. A lost reissue job is resent
on `cards.priority`. To see what happened to a candidate: `admit_card` rows by version (`invalid_reason`: `photo
changed`, `seat changed`, `printed details changed`, `the seat was withdrawn`), `card_job.priority`, and the
`application.photo` audit log line (before and after keys, user id) with the `photo_version` row.

**Sizing from a 30-card sample (not a 9 lakh run).** The integration test `services/admitcard/src/admitcard.int.test.ts`
generates 30 cards against real Postgres, RabbitMQ and SeaweedFS with one worker (prefetch 4), kills that worker at
the 15th card and lets a second finish. It prints its measurements:

| Measured (laptop, Windows, Docker Desktop) | Value |
|---|---|
| 30 cards, including the kill and the hand-over (6 runs) | 2.3 to 5.1 s, 6 to 13 cards/s (slower while the laptop was also building the stack) |
| Drawing one card alone (pdf-lib, QR as vectors), no I/O | 34 ms of CPU |
| PDF size with the test's photo (240 x 300 PNG of noise, 200 KB) | 259 KiB |
| Heap growth over the 30 cards | at most 35 MiB, released after (no per-card state is kept) |
| Peak RSS of the whole test process | 162 to 191 MiB |

What that means for 9 lakh cards (an estimate from the sample, not measured):

- **Time.** At the sample's slowest rate (6 cards/s), one worker needs about 42 hours; at its fastest (13 cards/s)
  about 19 hours. CPU is not the limit (34 ms a card is 29 cards/s on one core); the rest is the round trips per card
  (claim, read photo and signature, write the PDF, commit). At the slow rate, 4 workers would take about 10.5 hours and
  8 about 5 hours, but only if throughput grows linearly, which is an assumption, not a measurement. The likely
  ceilings are the object store's PUT rate (SeaweedFS on the same disk), the Postgres connection pool (each worker
  holds up to its prefetch plus one connection) and the broker's delivery rate at the chosen prefetch. On the single demo instance (one `card-worker` in the 768 MB workers container) a full 9 lakh
  release would take most of two days; raise `CARD_BULK_PREFETCH` (up to 32) and run more `card-worker` containers
  for a real release. Candidates can still download cards as they become ready.
- **Memory.** Flat per worker: each in-flight card holds its photo, signature and PDF (well under 1 MB), so prefetch 4
  needs a few MB above the process's baseline. The worker fits the 768 MB workers budget at any card count.
- **Storage.** 9 lakh x 259 KiB is about 220 GiB with the test's noise photos. Real photos are JPEGs of 20 to 50 KB
  that pdf-lib embeds unchanged, so a real card is roughly photo + signature + 15 KB of text and QR, about 60 to 90
  GiB for 9 lakh. The demo's SeaweedFS volume is sized for samples, not for a full release.
- **Queue.** The release queues the jobs in batches of 5,000 through the outbox, so the relay and the workers
  overlap. A full release leaves up to 9 lakh small messages (a few hundred bytes each) waiting in `cards.bulk`; quorum
  queues keep them on disk. Not tried at that depth.

**Reissue wait from a 30-card sample (not a 9 lakh run).** `services/admitcard/src/reissue.int.test.ts` releases 30
cards with the bulk consumer slowed to 150 ms a card (standing in for a long backlog), changes two candidates' photos
once 5 cards are ready (one already drawn, one still waiting in `cards.bulk`), and measures until both new cards are
`READY`:

| Measured (laptop, Docker Desktop) | Value |
|---|---|
| Photo change to both reissued cards `READY` (projection, relay, priority worker), 4 runs | 0.8 to 1.7 s |
| Bulk cards still waiting when the reissues were ready | 17 to 19 of 30 |
| Through the whole stack (e2e): photo change to the old QR answering invalid | 2.1 s (the first check, polled every 2 s to stay under the QR rate limit) |
| Through the whole stack (e2e): photo change to the new card `READY` | 2.1 s |

At 9 lakh the bulk backlog is hours long (above), but a reissue is still one card's work plus the outbox relay's
latency: the priority consumer takes it as soon as it arrives, whatever `cards.bulk` holds. The estimate is one to a
few seconds per reissue while a release runs (each worker draws one reissue at a time beside its bulk prefetch), not
measured at that size. The QR invalidation does not depend on the card worker at all: it is the event's trip to
public-read.

The queue position (Scenario 6) comes later; `queuePosition` is `null` until then.

## 4. Answer-sheet upload (Scenario 7)

1. A hub signs in (`demo.hub` locally) and opens a session per batch: `POST /api/v1/hub/sessions` with the batch id,
   exam, shift and the manifest (each sheet's key `{exam}:{shift}:{roll}:{serial}` and sha256). The same batch id
   reopens the same session; a different manifest under that id is refused (409).
2. It uploads sheets: `PUT /api/v1/hub/sessions/{id}/sheets/{sheetKey}` with the PNG and `X-Content-SHA256`. After a
   broken link it asks `GET /api/v1/hub/sessions/{id}` for `missing` and sends only those.
3. `POST /api/v1/hub/sessions/{id}/commit` once nothing is missing (409 lists what still is).
4. `ingest-worker` reads each new sheet once, stores its 150 responses and emits `SheetAccepted`. `COMMITTED` only
   means nothing is missing: the session's `complete` is true once every entry's sheet is `ACCEPTED`, and `problems`
   lists the sheets that keep it from that (`QUARANTINED`: send a rescan; `CONFLICT`: review). The counts in
   `BatchCommitted` are a snapshot at commit; the session view is the live answer.

What is safe to repeat: a resend of a sheet, of a whole batch, or a batch under a new id creates no new sheet and no
new ingest job (the unique key `(exam, shift, roll, serial)` decides). A different image for a sheet already in is
kept as a `sheet_conflict` with a `SheetFlagged` event, never written over the first. A corrupt image is quarantined
with a `SheetQuarantined` event naming the hub and batch; the rest of the batch carries on. A rescan of a quarantined
sheet (in any batch) replaces it: the old scan moves to `sheet_scan_history`, the sheet is ingested once more, and
the earlier batch becomes complete when the rescan is accepted. A sheet whose
recognition data is missing is accepted but marked `readable = false` (manual review comes later). A killed
`ingest-worker` loses nothing: a job commits its responses, state and event together before the ack, and a
redelivery of a finished sheet does nothing. Try it: `docker compose kill ingest-worker` during an upload, then
`docker compose up -d ingest-worker`.

### 4.1 Corrupt sheet image (Scenario 16)

A sheet whose stored image no longer matches its checksum, or cannot be decoded, is quarantined on the first attempt
(no retry: reading it again gives the same bytes). The worker moves on to the next job, so the rest of the batch is
not held up, and nothing goes to `scan.ingest.dlq`. `SheetQuarantined` names the hub, batch, sheet and reason, and the
notification service files it on the alert for that hub and batch (§8).

Runbook:

1. `GET /api/v1/admin/alerts?status=OPEN` (controller or board admin) lists open alerts, newest first, each with its
   hub, batch, and every quarantined sheet with its key, reason and image object key.
2. `POST /api/v1/admin/alerts/{id}/ack` records who is handling it.
3. Ask the hub to rescan the sheets named. A rescan can go in any batch: it replaces the quarantined scan (the old one
   is kept in `sheet_scan_history`) and is ingested once more.
4. Each accepted rescan resolves its sheet on the alert (`SheetQuarantineCleared`); the alert is `RESOLVED` when every
   sheet on it is, and the original batch's session turns `complete`. A rescan that is corrupt too is added to the
   rescan batch's own alert and stays open until a later scan is accepted.

Sample measurements (30 sheets, 1 corrupt, through the stack; `tests/e2e/scenario16-quarantine.e2e.test.ts`):
all 30 read within 1.9 s of the upload starting, the alert visible through the gateway 0.06 s later. In `services/scanning/src/quarantine.int.test.ts` (30 sheets, one cut short and one damaged in storage,
one worker taking one job at a time in upload order) both are quarantined on the first attempt and all 28 others are
accepted, none retried. At 9 lakh sheets a quarantine costs one job like any other sheet; alerts are one row per batch,
so a hub with a broken scanner gives one alert per batch, not one per sheet.

The simulated hub (`simulators/hub`) draws sample sheets with known answers and can cut an upload partway. The scanner's
recognition result travels in the PNG (a `ph-omr` text chunk); optical mark recognition itself is out of scope.

**Sizing from a 40-sheet sample (not a 9 lakh run).** `services/scanning/src/scanning.int.test.ts` uploads a batch of 40
sheets through the API (cut after 15, then resumed), sends it twice, and ingests it with one worker (prefetch 8)
that is killed at the 15th sheet and replaced. Real Postgres, RabbitMQ and SeaweedFS on a laptop (3 runs):

| Measured | Value |
|---|---|
| Sheet image (simulated 150 dpi grayscale scan) | 252 KiB |
| Upload through the API, one hub connection, one sheet at a time | about 16 sheets/s (2.5 s for 40, including the cut) |
| Ingest, one worker, including the kill and the hand-over | 36 to 49 sheets/s (0.8 to 1.1 s for 40) |
| Heap growth over the batch | at most 8 MiB |
| Peak RSS of the whole test process | 140 to 170 MiB |

What that means for 9 lakh sheets (an estimate from the sample, not measured):

- **Ingest.** One worker at 36 to 49 sheets/s takes 5 to 7 hours; two take about half that if Postgres keeps up (an
  assumption). Memory is flat per worker: each in-flight sheet holds one image (prefetch 8 is about 2 MB).
- **Upload.** One hub connection at 16 sheets/s would need about 16 hours for 9 lakh sheets; the load is spread over
  many hubs, each sending its own batches in parallel. The gateway's general limit (`RATE_LIMIT_PER_MINUTE`, 600 a
  minute per address) is below one hub's 960 a minute, so hubs need their own higher limit before real use.
- **Storage.** About 216 GiB of images in the object store at the sample's size.
- **Database.** One row per question (FR-SCAN-009) is 13.5 crore `sheet_response` rows for 9 lakh sheets, roughly
  10 to 15 GB with the primary key. This is the table to watch; partitioning it by exam and shift is the next step if
  it grows past one exam.

## 5. Answer keys, scoring and normalisation (Scenario 10)

1. As `demo.controller`, `POST /api/v1/admin/answer-keys` with `{examId, status, reason, shifts: [{shiftId,
   questions: [150 × {qNo, accepted: ["B"] | ["B","D"], dropped}]}]}` and an `Idempotency-Key`. Every shift named gets
   its next version in one transaction (all or none; FR-KEY-006). `FINAL` closes a shift: no version after it.
2. Each version starts a scoring run of its shift: the scorable sheets at that moment, cut into chunks of
   `SCORING_CHUNK_SIZE` (1,000) by sheet id, one `ScoreChunk` job each on `scoring.chunks`. `scoring-worker` writes one
   mark per sheet and key version (unique), so a resent job or a killed worker never scores a sheet twice. The last
   chunk scores any sheet that arrived during the run. A sheet that arrives after a key is scored on arrival.
3. When all of a publication's runs are complete, its saga queues `Normalise`: the exam is normalised against every
   shift's current key, as a new numbered `normalisation_version` with its statistics, key versions and result hash.
   If a shift has sheets but no key yet, or its run is still going, the saga ends without a version and says which
   shifts (`GET /api/v1/admin/scoring?examId=…`, `sagas[].outcome`). `POST /api/v1/admin/normalisation` normalises
   again on request, e.g. after late sheets.
4. `GET /api/v1/admin/marks?examId=…&rollNo=…`, or a candidate's own `GET /api/v1/me/marks`, lists each key version's
   raw mark, each revision's changed questions with the candidate's outcome before and after, and every normalised
   mark with its change.

A shift whose marks all equal (SD 0) gets the overall mean, and the worker logs a `SHIFT_SD_ZERO` alert.
`docker compose kill scoring-worker` during a run, then `docker compose up -d scoring-worker`: the run completes with
one mark per sheet.

**Sizing from a 90-sheet sample (not a 9 lakh run).** `services/evaluation/src/evaluation.int.test.ts` publishes keys
for three shifts of 30 sheets (chunks of 8, so 12 chunks), scores them with one worker and normalises; then revises
one shift with the worker killed halfway. Real Postgres and RabbitMQ on a laptop (3 runs):

| Measured | Value |
|---|---|
| Publish to normalised, 90 sheets, 12 chunks, one worker | 0.7 to 1.3 s (70 to 123 sheets/s) |
| Scoring one sheet (CPU only, 150 questions) | about 16 µs |
| Normalisation arithmetic, 3 lakh marks (CPU only, exact integers) | about 1.2 s |
| Memory on the stack after e2e | scoring-worker 38 MiB, evaluation 49 MiB |

What that means for 9 lakh sheets (an estimate, not measured):

- **Scoring.** The sample's rate is set by the job round trip of its tiny chunks (8 sheets), not by scoring: the
  arithmetic is 16 µs a sheet, about 15 s of CPU for 9 lakh. The real cost is two inserted rows per sheet (the mark and
  its `SheetScored` outbox row) plus relaying 9 lakh events. Assuming 2,000 to 5,000 sheets/s per worker for
  1,000-sheet chunks, a full scoring is 3 to 8 minutes per worker, and chunks spread over workers
  (`docker compose up --scale scoring-worker=N`). A 3 lakh re-score (one shift) is a third of that.
- **Normalisation.** About 4 s of arithmetic for 9 lakh marks, then 9 lakh `normalised_mark` rows written in one
  transaction (estimated well under a minute, not tried).
- **Database.** One `mark` row per sheet per key version (about 200 bytes with the 150-letter outcomes): about 180 MB
  per full scoring, plus the same number of `normalised_mark` rows per normalisation. Old versions are kept for
  history (FR-SCORE-005).

## 6. Result day

_TODO (after Scenario 12/13 and the load test): read-model capacity, measured lookups per second and where it
struggles, notification drain time with WhatsApp + SMS, what scales, what breaks first._

## 7. Keeping marks and money correct

_TODO: outbox/inbox, constraints, reconciliation jobs and the invariant checker, with how each is monitored._

## 8. Monitoring and alerts

_TODO: metrics and alert thresholds from NFR-OPS-003/004 for the rest._

Operator alerts are kept by the notification service (`ops_alert`), read with `GET /api/v1/admin/alerts` and
acknowledged with `POST /api/v1/admin/alerts/{id}/ack`. Each new alert sheet is also logged at `error` level with
`alert` set (the stand-in for paging: in production a log-based alarm on that field pages the on-call operator).

| Alert | Raised by | Names | Clears when | Built |
|---|---|---|---|---|
| `SHEET_QUARANTINED` | `SheetQuarantined` (corrupt image, FR-SCAN-005) | hub, batch, each sheet and reason | every sheet on it has an accepted rescan | yes (Scenario 16) |
| DLQ not empty | queue depth | queue | the DLQ is replayed or drained | later |
| `MISSING_SHEET_SUSPECTED` | attendance without a sheet (FR-SCAN-008) | exam, shift, roll | the sheet arrives | later |

## 9. Production shape (beyond the demo)

_TODO: managed data services (RDS with synchronous standby for RPO 0, Amazon S3, Amazon MQ cluster, ElastiCache with
replicas) via env changes only, ECS services per component with autoscaling on queue depth, CloudFront in front of
public-read._
