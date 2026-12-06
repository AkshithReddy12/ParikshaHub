# ParikshaHub

The platform that takes a state recruitment exam from application to final selection: fees, centre allocation,
admit cards, answer-sheet scanning, scoring, answer-key objections, result publication and notifications, built so
that last year's failures cannot repeat.

> **Status: design baseline.** The design documents are written; services are being built in the order in
> [docs/solution.md](docs/solution.md#8-scenario-status). This README grows with each step.

## Quick start

Needs only a container runtime (Docker with Compose v2).

```sh
git clone https://github.com/AkshithReddy12/ParikshaHub.git
cd ParikshaHub
docker compose up -d --build --wait   # same as `pnpm run up` or `make up`
```

It builds one app image, creates any missing service database, starts everything and returns once every container
reports healthy. `docker compose down` stops it (add `-v` to delete the data). Note `pnpm up` without `run` is pnpm's
own update command.

| Component | URL (local) |
|---|---|
| Web app (sign in with a demo login below) | http://localhost:8080 |
| API gateway (`/api/v1/...`, `/healthz`, `/readyz`) | http://localhost:8080/api/v1 |
| PostgreSQL (one database per service) | `localhost:5432` |
| Redis | `localhost:6379` |
| RabbitMQ management UI | http://localhost:15672 (`ph` / `ph_local_only`) |
| SeaweedFS S3 API | http://localhost:8333 |
| Payment gateway simulator (checkout page) | http://localhost:8090 |

**Demo logins.** One per role, password `parikshahub-demo` (set `DEMO_PASSWORD` to change it): `demo.candidate`,
`demo.board_admin`, `demo.controller`, `demo.finance`, `demo.subject_expert`, `demo.evaluator`, `demo.helpdesk`,
`demo.invigilator`, `demo.department`, `demo.hub`.

**Web app.** http://localhost:8080 is a small React app (`apps/web`) served by the gateway on the API's own origin.
Sign in as any demo login to see that role's menu; candidates can also register. The admit-card check
(http://localhost:8080/check) needs no login: paste the text of a card's QR code (`PHCARD1:…`). Each role's screens
are being added in turn; the rest show as "coming soon". A candidate can apply (photo, signature and documents upload
straight to the object store), pay the fee at the simulated gateway and come back to a paid fee, change the photo,
and download and check the admit card once a seat is allocated, and see their marks. The board administrator
(`demo.board_admin`) sets up the exam (centres and seats per shift, shift times, nearby districts, districts) and
cancels a centre or some of its shifts. The exam controller (`demo.controller`) starts allocation runs and approves or
discards them (with each run's summary and who moves), seats the exceptions, verifies the base run, releases admit
cards and follows their progress, and looks up a candidate's notifications; the board administrator reads these
pages. A scanning hub (`demo.hub`) sends a batch of answer-sheet images; sending the same batch again after a dropped
connection sends only what the server has not got. The controller publishes and revises each shift's answer key,
watches the scoring runs, looks up a roll number's marks with what each key revision changed, and acknowledges
alerts for sheets that could not be read; the board administrator reads these too. Sample sheets for the hub screen
(at most 30) and their shift's answer key:
`pnpm sample-sheets -- --count 20 --shift S1 --rolls R00000001 --corrupt 5` writes `sample-sheets/` (`--rolls`
puts real candidates' roll numbers first, so their marks show on their Marks page; `--corrupt` cuts those sheets
short, so they are set aside and an alert opens). Demo order: candidates apply and pay before the base run, since an
exam has one base run. To work on it with live reload, run the stack and
`pnpm --filter @ph/web dev` (http://localhost:5173, API calls go to :8080).

```sh
curl -s -X POST localhost:8080/api/v1/auth/login -H 'content-type: application/json' -d '{"username":"demo.candidate","password":"parikshahub-demo"}'
# → {"token":"…","role":"CANDIDATE","expiresAt":"…"}; send it as Authorization: Bearer <token>
```

`POST /api/v1/echo` with `{"message":"hi"}` and then `GET /api/v1/echo/{id}` exercises a sample service end to end:
the gateway checks the token and forwards a signed identity, the echo service writes the row and an outbox event in
one transaction, the relay publishes it to RabbitMQ, and the consumer marks the row processed under the same trace ID
(`X-Trace-Id` on every response). The clock and fault-injection endpoints under `/api/v1/test/` answer only the
board admin, and exist only when `TEST_CONTROL_ENABLED=true`.

**Applying and paying (Scenario 1).** `POST /api/v1/auth/register` creates a candidate account. The candidate asks
`POST /api/v1/me/uploads` for presigned URLs and PUTs the photo, signature and documents straight to object storage,
attaches documents with `POST /api/v1/me/documents`, and submits with `POST /api/v1/me/application`. Payment then
shows ₹500 due at `GET /api/v1/me/fees`; `POST /api/v1/me/fees/{id}/orders` returns the simulator's checkout URL.
`PUT /api/v1/test/faults/payment` makes the simulator time out or send duplicate callbacks, held until
`POST /api/v1/test/simulators/payment/release`; with `PUT /api/v1/test/clock` in between, the second callback arrives an
hour later. `tests/e2e/scenario1-payment.e2e.test.ts` runs exactly this.

**Allocating seats (Scenario 2).** The catalog seeds the demo exam's 450 centres (log in as `demo.board_admin`, see
`GET /api/v1/admin/catalog/centres`). As `demo.controller`, `POST /api/v1/admin/allocation/runs` with
`{"examId":"EXAM-2026"}` queues a base run over every candidate whose fee is paid or waived; poll
`GET /api/v1/admin/allocation/runs/{runId}`, read `GET /api/v1/admin/allocation/exceptions`, then
`POST /api/v1/admin/allocation/runs/{runId}/approve` to send the seats out. `{"examId":"EXAM-2026",
"resolveExceptions":true}` then seats the unplaced candidates in the nearest free seats (approve it too).
docs/operations.md §2 has the 9 lakh load run. `tests/e2e/scenario2-allocation.e2e.test.ts` runs this through the stack.

**Admit cards (Scenario 4).** As `demo.controller`, `POST /api/v1/admin/admit-cards/release` with
`{"examId":"EXAM-2026"}`; `card-worker` draws one PDF per seated candidate into `cards/{candidateId}/v{n}.pdf`, and
`GET /api/v1/admin/admit-cards?examId=EXAM-2026` shows progress. A candidate reads `GET /api/v1/me/admit-card` and gets
a 5-minute download link from `POST /api/v1/me/admit-card/download`. `docker compose kill card-worker` mid-release, then
`docker compose up -d card-worker`: every card still ends `READY` exactly once. docs/operations.md §3 has the 30-card
sample and what it means for 9 lakh. `tests/e2e/scenario4-cards.e2e.test.ts` runs this through the stack.

**Photo change after the card (Scenario 5).** A candidate with a submitted application may change their photo until 48
hours before their shift, after every deadline: `POST /api/v1/me/uploads` with `purpose: PHOTO`, upload, then
`PUT /api/v1/me/application/photo {"uploadId": …}` with an `Idempotency-Key`. Their card is superseded at once and only
theirs is drawn again, on `cards.priority`, ahead of the bulk run. Anyone can check a card's QR without logging in:
`GET /api/v1/public/qr/{token}` (the token is in the candidate's `GET /me/admit-card` and in the QR code) answers valid
or not, the card version, a masked name, centre and shift, nothing else. The old card shows invalid within 60 seconds.
docs/operations.md §3 has the sample measurements. `tests/e2e/scenario5-photo.e2e.test.ts` runs this through the stack.

**Centre cancelled (Scenario 3).** As `demo.board_admin`, `POST /api/v1/admin/centres/{centreCode}/cancel` with
`{"shiftIds":["S1"],"reason":"…"}` and an `Idempotency-Key`. Allocation queues a relocation run by itself that moves
only the candidates seated there (same shift in the district first, then other shifts, other preferences, nearby
districts; accessibility candidates first). As `demo.controller`, review
`GET /api/v1/admin/allocation/runs/{runId}/changes` and approve it: the moved candidates' old cards turn invalid in the
QR check, new cards are drawn on the priority queue, and each moved candidate gets one notification
(`GET /api/v1/admin/notifications?candidateId=…`; a log sink for now). docs/operations.md §2.1 has the runbook and the
sample measurements. `tests/e2e/scenario3-cancel.e2e.test.ts` runs this through the stack.

**Answer-sheet upload (Scenario 7).** As `demo.hub`, `POST /api/v1/hub/sessions` opens a batch with its manifest,
`PUT /api/v1/hub/sessions/{id}/sheets/{sheetKey}` sends each sheet image, `GET /api/v1/hub/sessions/{id}` lists what is
still missing after a broken upload, and `POST /api/v1/hub/sessions/{id}/commit` closes the batch. `ingest-worker`
stores each sheet's 150 answers once. `simulators/hub` makes sample batches and can cut an upload partway.
docs/operations.md §4 has the 40-sheet sample and what it means for 9 lakh.
`tests/e2e/scenario7-scanning.e2e.test.ts` runs this through the stack.

**Corrupt sheet image (Scenario 16).** A sheet whose image cannot be decoded or no longer matches its checksum is
quarantined, and the rest of its batch is still read. As `demo.controller`, `GET /api/v1/admin/alerts?status=OPEN`
shows one alert per hub and batch naming each quarantined sheet and why; `POST /api/v1/admin/alerts/{id}/ack`
acknowledges it. When the hub sends a rescan (in any batch) and it is accepted, the sheet is resolved, and the alert is
once all of its sheets are. docs/operations.md §4.1 has the runbook.
`tests/e2e/scenario16-quarantine.e2e.test.ts` runs this through the stack.

**Answer keys and scoring (Scenario 10).** As `demo.controller`, `POST /api/v1/admin/answer-keys` with the exam, a
status (`PROVISIONAL`, `REVISED`, `FINAL`), a reason and all 150 questions of each shift publishes key versions for
those shifts together. `scoring-worker` scores each shift's sheets in chunks (one mark per sheet and key version) and the
exam is normalised once every shift is scored. `GET /api/v1/admin/scoring?examId=…` shows runs, sagas and the latest
normalisation; `GET /api/v1/admin/marks?examId=…&rollNo=…` (or a candidate's `GET /api/v1/me/marks`) explains how each
key revision changed the marks. docs/operations.md §5 has the sample and what it means for 9 lakh.
`tests/e2e/scenario10-keys.e2e.test.ts` runs this through the stack.

### Developing

Needs Node.js 22.12 or later and pnpm (the pinned version is in `package.json`; `npm i -g pnpm` or `corepack enable`).

```sh
pnpm install
docker compose up -d --wait postgres redis rabbitmq objectstore   # integration tests need these
docker compose run --rm objectstore-init                          # creates the buckets (once)
pnpm check        # format check, lint, build, typecheck, unit and integration tests: the same steps CI runs
pnpm run up && pnpm test:e2e   # end-to-end tests against the whole stack on localhost:8080
```

Single steps: `pnpm lint`, `pnpm build`, `pnpm typecheck`, `pnpm test` (unit), `pnpm test:integration`, `pnpm format`.
Tests and typechecks read workspace packages from their `src/`, so they never run a stale build.

_To come: scenario runner, load test, scaling a worker, demo logins, live URL, video link._

**Deployment.** The public demo runs everything in containers on one AWS EC2 instance (Postgres, SeaweedFS, RabbitMQ
and Redis included), with the app services bundled into a few containers, HTTPS via Caddy, and daily EBS snapshots.
Every setting comes from environment variables. See [ADR-010](docs/solution.md#adr-010-deployment-everything-in-containers-on-one-ec2-instance)
and [operations.md](docs/operations.md).

## Stack

| Layer | Choice | Why (details in the decision records) |
|---|---|---|
| Frontend | React + Vite | Required by the brief |
| Backend | Node.js 22, Express, TypeScript | Required by the brief |
| Database | PostgreSQL 17 + Drizzle ORM with SQL migrations | Required; Drizzle declares the CHECK and partial unique constraints the invariants rely on ([ADR-003](docs/solution.md#adr-003-orm-drizzle-with-sql-migrations)) |
| Cache | Redis 8 | Required; read models, platform clock, shared rate limiter |
| Broker and queues | RabbitMQ 4 (quorum queues) | Native retries, DLQs, priority queues, back-pressure ([ADR-001](docs/solution.md#adr-001-broker-rabbitmq-4-quorum-queues)) |
| Object storage | SeaweedFS (S3 API), locally and on the demo | Code uses only the S3 API; MinIO's free edition was archived in 2025 ([ADR-004](docs/solution.md#adr-004-object-storage-seaweedfs-s3-api)) |

## Repository layout

```
apps/web/            React + Vite UI (candidate, staff, helpdesk)
apps/runner/         Container entrypoint: starts the components listed in PH_COMPONENTS
packages/platform/   Shared library: outbox/inbox, broker, clock, tracing, logging, errors
packages/contracts/  Event and API schemas (zod), shared by producers and consumers
services/<name>/     One folder per service; its workers are extra entrypoints of the same package
                     (services/echo is a small sample proving gateway → database → outbox → consumer)
simulators/<name>/   Payment gateway, SMS, WhatsApp, scanning hub, department endpoint
tests/               Scenario runner, scenario tests, random-sequence (property) tests
loadtest/            k6 result-lookup load test
infra/               Postgres init, RabbitMQ and SeaweedFS config
deploy/aws/          Demo deployment on one EC2 instance: Caddy TLS config, database backup script
docs/                SRS, solution, data model, OpenAPI, events, operations
```

## Documents

| Document | What it covers |
|---|---|
| [docs/srs/ParikshaHub_SRS_v1.2.md](docs/srs/ParikshaHub_SRS_v1.2.md) ([.docx](docs/srs/ParikshaHub_SRS_v1.2.docx)) | Derived requirements, conflicts and decisions (the baseline) |
| [docs/solution.md](docs/solution.md) | Architecture diagram, service and worker boundaries, decision records, scenario table, limitations, AI use |
| [docs/data-model.md](docs/data-model.md) | Every service's tables and the constraints that enforce each invariant |
| [docs/openapi.yaml](docs/openapi.yaml) | Every public, candidate, staff, hub, department and test-control endpoint |
| [docs/events.md](docs/events.md) | Every event and queue: shapes, versions, producers, consumers, retry rules, department verification |
| [docs/operations.md](docs/operations.md) | Deployed setup on AWS (written); admit-card release and result-day plans, monitoring, cost (to come) |
