# ParikshaHub — Events and Queues

This is the catalogue of every event and queue: message shapes, versions, producers, consumers and retry rules,
plus how a department verifies a notification. Payload schemas are defined in code with zod in
`packages/contracts/src/events/*.ts`; this document is the reviewed contract, and a test checks that every event type
in code appears here.

Contents: [1 Envelope](#1-envelope) · [2 Topology](#2-broker-topology) · [3 Queues](#3-queues) ·
[4 Delivery rules](#4-delivery-and-retry-rules) · [5 Versioning](#5-versioning) · [6 Event catalogue](#6-event-catalogue) ·
[7 Job messages](#7-job-messages) · [8 Department notifications](#8-department-notifications-and-verification) ·
[9 Tracing](#9-tracing)

---

## 1. Envelope

Every event, on every version, carries this envelope. Consumers must ignore unknown envelope and payload fields.

```json
{
  "eventId": "0193a6f0-7c1e-7b52-9d1e-2f0c4b8e1a11",
  "type": "FeePaid",
  "schemaVersion": "1.0",
  "occurredAt": "2026-12-05T10:15:02.120Z",
  "producer": "payment",
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
  "causationId": "0193a6f0-7a00-7000-8000-000000000001",
  "aggregate": { "type": "FeeObligation", "id": "0193a6...", "version": 3 },
  "payload": { }
}
```

| Field | Rule |
|---|---|
| `eventId` | UUIDv7, generated in the producing transaction; the dedup key for every consumer |
| `schemaVersion` | `major.minor`. Minor = additive only. Major = breaking; routed separately (§5) |
| `occurredAt` | Platform clock at commit |
| `traceId` | W3C trace id of the request or job that caused it (§9) |
| `causationId` | `eventId` or command id that caused this event |
| `aggregate.version` | Monotonic per aggregate; consumers drop versions ≤ applied and hold/re-fetch on gaps |

AMQP properties: `message_id = eventId`, `type = type`, `content_type = application/json`, `delivery_mode = 2`
(persistent), header `traceparent`, header `x-schema-version`.

## 2. Broker topology

RabbitMQ 4 (ADR-001).

```
ph.events   (topic, durable)      routing key: {producer}.{EventType}.v{major}     e.g. payment.FeePaid.v1
ph.jobs     (direct, durable)     routing key: queue name                          e.g. cards.priority
ph.retry    (direct, durable)     routing key: {queue}.retry.{n}  -> TTL queue -> dead-letters back to ph.jobs / the event queue
ph.dlx      (direct, durable)     routing key: {queue}             -> {queue}.dlq
```

Each consuming service declares one quorum queue per service for events, `{service}.events`, bound to the
routing keys it needs (listed in §6). Each work queue in §3 is a quorum queue bound on `ph.jobs`.

All work and event queues: `x-queue-type=quorum`, `x-delivery-limit=10`, `x-dead-letter-exchange=ph.dlx`,
`x-dead-letter-routing-key={queue}`, `x-dead-letter-strategy=at-least-once`, `x-overflow=reject-publish` (producers
get a nack and keep the outbox row unpublished rather than dropping it).

Retry rungs `{queue}.retry.{n}` are durable classic queues with a fixed `x-message-ttl` that dead-letter back to
`{queue}` through the default exchange. DLQs `{queue}.dlq` are durable classic queues: they have no delivery limit,
so inspecting one never drops a message. `@ph/platform/events` `declareQueue()` declares all three.

## 3. Queues

| Queue | Producer | Consumer (container) | Message | Prefetch | Retry ladder | DLQ | Notes |
|---|---|---|---|---|---|---|---|
| `{service}.events` | outbox relays | each service's event handler | events (§6) | 50 | 5 s, 30 s, 5 min | `{service}.events.dlq` | Inbox dedup |
| `allocation.runs` | allocation | allocation-worker | `RunAllocation`, `PublishAllocations` | 1 | 30 s ×3 | `allocation.runs.dlq` | One run per exam at a time (Postgres session advisory lock held for the job). Resumable: chunks commit with the run's progress |
| `cards.priority` | admitcard (projections, and the gap checker's resends) | card-worker (dedicated consumer and channel) | `GenerateCard` | 1 | 5 s, 30 s, 5 min | `cards.priority.dlq` | Reissues: photo change, reallocation, corrected details (Scenario 5). Its own consumer means a reissue never waits behind the bulk backlog (FR-CARD-008); a lost reissue job is resent here, not on `cards.bulk` |
| `cards.bulk` | admitcard (release and gap checker) | card-worker | `GenerateCard` | 4 (`CARD_BULK_PREFETCH`) | 5 s, 30 s, 5 min | `cards.bulk.dlq` | Bulk release. A worker killed mid-card loses nothing: the unacked message is redelivered and overwrites the same key |
| `scan.ingest` | scanning | ingest-worker | `IngestSheet` | 8 (`INGEST_PREFETCH`) | 5 s, 30 s, 5 min | `scan.ingest.dlq` | One job per logical sheet, sent when the sheet is first received. Corrupt image → quarantine on the first attempt, not retry (Scenario 16) |
| `scoring.chunks` | evaluation | scoring-worker | `ScoreChunk`, `Normalise` | 1 | 10 s, 1 min, 5 min | `scoring.chunks.dlq` | 1,000 sheets per chunk (`SCORING_CHUNK_SIZE`); `Normalise` once a saga's runs are complete |
| `notify.whatsapp` | notification | whatsapp-sender | `SendNotification` | 20 | only on vendor-confirmed rejection (§4) | `notify.whatsapp.dlq` | Token bucket in Redis |
| `notify.sms` | notification | sms-sender | `SendNotification` | 20 | only on vendor-confirmed rejection (§4) | `notify.sms.dlq` | 100/s shared token bucket |
| `department.delivery` | notification | department-deliverer | `DeliverRevision` | 5 | platform-clock schedule: 1 m, 5 m, 15 m, 1 h, then hourly to 72 h | `department.delivery.dlq` | Persistent pending state in DB |
| `payment.reconcile` | payment (scheduler) | payment-reconciler | `QueryOrderStatus` | 10 | platform-clock schedule | `payment.reconcile.dlq` | First query 2 min after the order (`STATUS_CHECK_AFTER_SECONDS`), then backing off until the gateway answers or the order expires; a failed order is asked once more after 2 h (`LATE_CHECK_AFTER_MINUTES`) |
| `refund.reconcile` | payment (scheduler) | payment-reconciler | `SendRefund` / `QueryRefundStatus` | 10 | platform-clock schedule: 1 m, 5 m, 15 m, 1 h, 2 h, 4 h, 8 h, 12 h ×4, 8 h (~71 h), then an alert | `refund.reconcile.dlq` (unexpected errors only) | Refunds for duplicate charges and wrong amounts. A PENDING refund is asked about, never dead-lettered; the gateway dedups by refund id |

Every DLQ has a depth alert and a command to inspect and replay it: `pnpm dlq list <queue>` and
`pnpm dlq replay <queue> [--id <messageId>]`. Replay sends the message back to `<queue>` with its retry count reset,
and removes it from the DLQ only after the broker confirms the copy.

## 4. Delivery and retry rules

1. **Publishing.** Producers never publish directly. They write an outbox row in the same transaction as the
   state change. The relay publishes in `seq` order with publisher confirms, then sets `published_at`. A crash after
   publish and before marking causes a re-publish with the same `eventId`; consumers dedup. Before `outbox.add`, the
   producer locks the aggregate row (`SELECT … FOR UPDATE`) and bumps its version in the same transaction, so two
   writers never commit the same or reordered aggregate versions. Jobs are published as `mandatory`; every producer
   declares the queues it sends jobs to at start-up, and a job the broker cannot route fails the batch and stays
   pending instead of being lost. The relay waits at most 10 s for broker confirms, then rolls back and retries.
2. **Consuming.** `consume()` opens a transaction, inserts `inbox(consumer, eventId)` (conflict → ack and skip),
   checks `aggregate.version` against `projection_cursor`, applies the effect, writes any new outbox rows, commits,
   then acks. Ack happens only after commit.
3. **Stale and early events.** Version ≤ applied → ack and ignore. Version > applied + 1 → the handler either
   applies (if the event is a full-state snapshot, which all `*Changed` events are) or nacks to the retry ladder
   while the gap fills. This is `consume({ ordering: 'aggregate' })`, and it is only correct when the queue is bound
   to **every** event type of that aggregate. A consumer bound to some of them uses `ordering: 'latest'`: stale
   versions are dropped, and a version jump is not treated as a gap.
4. **Retry.** On a thrown error the message is republished to `ph.retry` with `x-attempt` incremented and routed to
   the next TTL queue; after the last rung it goes to the DLQ with `x-error` and `x-attempt` headers.
   Non-retryable errors (validation, corrupt input) go straight to the DLQ or to a domain quarantine.
5. **Vendor sends are different.** A send whose outcome is ambiguous (timeout, connection reset after write) is
   **never** retried on the same channel (D-02, FR-NOT-008). It waits for a receipt; at the receipt deadline it
   falls back to the other channel. Only a vendor response that confirms non-acceptance (HTTP 429/400 with an
   explicit rejection body) is retried on the same channel.
6. **Back-pressure.** Bounded prefetch; vendor senders block on the token bucket while holding unacked messages
   (bounded by prefetch), so the queue grows instead of the vendor being flooded. Queue depth and oldest-message age
   are exported and alerted.
7. **Graceful shutdown.** On SIGTERM a worker cancels its consumers, finishes in-flight messages up to 25 s, and
   exits. Unacked messages return to the queue on connection close.

## 5. Versioning

- **Minor (additive).** New optional fields only. Producers bump `schemaVersion` to `1.1`; routing key stays `.v1`.
  Consumers on 1.0 ignore the new fields.
- **Major (breaking).** The producer **dual-publishes** `v1` and `v2` (two outbox rows, same aggregate version)
  for the migration window. Old consumers stay bound to `.v1`; new consumers bind to `.v2`. A consumer that must read
  both uses an **upcaster** (`v1 → v2`) so the handler sees one shape. History stores both; replays upcast.
- **Retirement.** When no queue is bound to `.v1` (checked from the management API), the producer stops dual-publishing.
- Scenario 17 changes `AdmitCardReady` from v1 to v2 (see catalogue) and runs a v1 and a v2 consumer side by side.

## 6. Event catalogue

Notation: `?` = optional. All IDs are strings. Money is integer paise. Every event has the envelope of §1.

### application

| Event | v | Payload | Consumers |
|---|---|---|---|
| `ApplicationSubmitted` | 1.0 | `applicationId, candidateId, examId, rollNo, submittedAt, fullName, dob, gender, guardianName, mobileEnc, whatsappCapable, photoIdType, photoIdLast4, category, feeWaiverClaimed, districtPrefs[3], postPrefs[≤5], needsGroundFloor, needsScribe, photoKey, photoVersion, signatureKey` | payment, allocation, admitcard, results, notification |
| `ApplicationCorrected` | 1.0 | same full state as above + `changedFields[]` | allocation, admitcard, results, notification |
| `CandidatePhotoChanged` | 1.0 | `applicationId, candidateId, examId, photoKey, photoVersion`. Aggregate `CandidatePhoto`/`applicationId`, version = `photoVersion` (2, 3, … per change), so it never collides with the application's own versions | admitcard |
| `DocumentReviewed` | 1.0 | `applicationId, docType, version, status, reason?` | payment (caste rejected → fee due) |

`mobileEnc` is ciphertext under a key shared only with notification; no other consumer can read it.

### catalog

| Event | v | Payload | Consumers |
|---|---|---|---|
| `CentreShiftConfigured` | 1.0 | `centreShiftId, examId, centreCode, districtCode, shiftId, generalSeats, groundFloorSeats, scribeSlots, status, venue{name,address,startsAt,reportingAt,gateClosesAt}, version` (full state; emitted on every capacity, venue or shift-time change) | allocation, admitcard, application (shift start for the photo cutoff) |
| `CentreCancelled` | 1.0 | `examId, centreCode, centreShiftIds[], reason, effectiveAt`: the shifts this cancellation made `CANCELLED` (one event per exam). Aggregate `Centre`/`{centreCode}:{examId}`, version = the centre's version. The same transaction re-publishes each shift's `CentreShiftConfigured` with `status: CANCELLED`. A shift already cancelled emits nothing | allocation (marks the shifts cancelled for good, queues a relocation run) |
| `ProximityPolicyPublished` | 1.0 | `version, policy{district: nearby[]}` | allocation |
| `PostConfigured` | 1.0 | `postId, departmentId, title, vacancies` | results |
| `DepartmentConfigured` | 1.0 | `departmentId, name, webhookUrl` | notification |
| `PublicationScheduled` | 1.0 | `examId, publishAt` | results |

### payment

| Event | v | Payload | Consumers |
|---|---|---|---|
| `FeeObligationCreated` | 1.0 | `obligationId, kind, sourceId, candidateId, amountPaise` | (history) |
| `FeePaid` | 1.0 | `obligationId, kind, sourceId, candidateId, orderId, amountPaise, paidAt` | application, allocation, evaluation (objection fees) |
| `FeeWaived` | 1.0 | `obligationId, sourceId, candidateId` | application, allocation |
| `DuplicateChargeDetected` | 1.0 | `obligationId, orderId, amountPaise` | (alerts) |
| `PaymentAmountMismatch` | 1.0 | `obligationId, orderId, expectedPaise, takenPaise, via` | (alerts); the order is FAILED and the amount taken is refunded |
| `RefundRequested` | 1.0 | `refundId, sourceType, sourceId, orderId, amountPaise` | (history) |
| `RefundConfirmed` | 1.0 | `refundId, sourceType, sourceId, candidateId, amountPaise, confirmedAt` | evaluation, notification |
| `PaymentReconciled` | 1.0 | `orderId, before, after, via` | (finance dashboard) |

### allocation

| Event | v | Payload | Consumers |
|---|---|---|---|
| `AllocationRunCompleted` | 1.0 | `runId, examId, runNo, type, snapshotHash, algorithmVersion, resultHash, allocatedCount, exceptionCount` | (history, admin) |
| `AllocationChanged` | 1.0 | `candidateId, examId, allocationVersion, runId, centreShiftId?, seatKind?, active, reason` (full state; `centreShiftId` absent and `active: false` = withdrawn; `reason` `BASE_RUN` for the base run, `EXCEPTION_RESOLVED` for a resolution run, `CENTRE_CANCELLED` for a relocation run: a new seat for a candidate of a cancelled shift, or the withdrawal of their seat when no free seat was found). Aggregate `Allocation`/`candidateId`, version = `allocationVersion`. Emitted only after the controller approves the run | admitcard, application (photo cutoff), scanning, evaluation, notification |
| `AllocationExceptionRaised` | 1.0 | `candidateId, examId, runId, reason` (`NO_ACCESSIBLE_SEAT` / `NO_SEAT_IN_RANGE`), written with the run's chunk | (admin) |

### admitcard

| Event | v | Payload | Consumers |
|---|---|---|---|
| `CardJobQueued` | 1.0 | `candidateId, cardVersion, priority, enqueueSeq` | public-read |
| `AdmitCardReady` | 1.0 | `candidateId, cardVersion, objectKey, qrTokenHash, maskedName, centreShiftId, centreName, shiftId` | public-read, notification |
| `AdmitCardReady` | **2.0** | `candidateId, cardVersion, objectKey, qrTokenHash, holder{maskedName}, venue{centreShiftId, centreName, shiftId, reportingAt}` (breaking: fields moved into objects) | public-read (v2 consumer), Scenario 17 |
| `AdmitCardInvalidated` | 1.0 | `candidateId, cardVersion, qrTokenHash, reason (SUPERSEDED/WITHDRAWN), supersededBy?`. Aggregate `AdmitCard`/`candidateId`, version = the invalidated card's version. Written in the same transaction as the projection change that superseded the card; `supersededBy` is absent when withdrawn, or when the new seat's venue is not known yet | public-read, notification |

Projection rule for every version: public-read stores only the FR-CARD-010 fields (validity, card version, masked
name, centre, shift) from `AdmitCardReady`; v1 is upcast to v2 before handling. No version of the event carries a
photo, date of birth or ID number.

### scanning

| Event | v | Payload | Consumers |
|---|---|---|---|
| `BatchCommitted` | 1.0 | `hubId, batchId, sessionId, manifestCount, acceptedCount, pendingCount, quarantinedCount, conflictCount, complete` (by the state of each entry's sheet at commit: provisional while `pendingCount` > 0; the session view is the live answer) | (admin) |
| `SheetAccepted` | 1.0 | `sheetId, examId, shiftId, rollNo, sheetSerial, sha256, objectKey, responses[150], readable: boolean, unreadableReason?` | evaluation |
| `SheetQuarantined` | 1.0 | `hubId, batchId, sheetKey, reason, objectKey`. Aggregate `AnswerSheet`/`sheetId`, version = the scan number | notification (operator alert) |
| `SheetQuarantineCleared` | 1.0 | `hubId, batchId, sheetKey` (the rescan's hub and batch). Aggregate `AnswerSheet`/`sheetId`, version = the accepted scan's number (2 or more). Written with that scan's `SheetAccepted`: only a quarantined scan is ever replaced, so every earlier scan of the sheet is cleared | notification (resolves the alert) |
| `SheetFlagged` | 1.0 | `examId, shiftId, rollNo?, sheetId? (absent for MISSING_SHEET_SUSPECTED), flag (ABSENT_WITH_SHEET / CHECKSUM_CONFLICT / MISSING_SHEET_SUSPECTED), detail` | evaluation |
| `AttendanceRecorded` | 1.0 | `examId, shiftId, rollNo, status, effectiveAt, recordId, conflictOpen, version` | evaluation |

### evaluation

| Event | v | Payload | Consumers |
|---|---|---|---|
| `ManualReviewRequired` | 1.0 | `taskId, examId, shiftId, sheetId?, rollNo?, kind` (`kind = MISSING_SHEET` has no sheet) | (review queue UI) |
| `ManualReviewResolved` | 1.0 | `taskId, sheetId, outcome, decidedBy, reason` | (history) |
| `AnswerKeyVersionPublished` | 1.0 | `publishBatch, examId, versions[{keyVersionId, shiftId, number, status, changedQuestions[{q, from, to, dropped}]}], reason` (`from`/`to` are the accepted options, e.g. `B` or `B,D`, or `DROPPED`) | (history; the re-scoring saga runs inside evaluation) |
| `ObjectionFiled` | 1.0 | `objectionId, candidateId, shiftId, qNo, amountPaise` | payment (creates ₹100 obligation) |
| `ObjectionDecided` | 1.0 | `shiftId, qNo, decision, reason, objectionIds[]` | payment (refunds if upheld), notification |
| `SheetScored` | 1.0 | `markId, sheetId, sheetSha256, examId, shiftId, rollNo, keyVersionId, scoringRuleVersion, raw ("37.75"), correct, wrong, blank, droppedAwarded`. One per mark, so one per (sheet, key version) | (history; merit rebuild source) |
| `ScoringRunCompleted` | 1.0 | `runId, examId, shiftId, keyVersionId, sheetCount` | (history) |
| `NormalisationComputed` | 1.0 | `normalisationVersionId, examId, number, keyVersions{}, shiftStats{}, overallStats{}, ruleVersion, resultHash, marks (count), reason`; `marksObjectKey` is added (1.1) with the results service | results |
| `MarkWithdrawn` | 1.0 | `markId, sheetId, reason` | (history). Results never applies it directly: the next `NormalisationComputed` version excludes the mark |

`NormalisationComputed` will point at a gzipped JSONL of normalised marks in object storage (`marksObjectKey`)
rather than carry 9 lakh rows; results verifies its `resultHash` after reading it. The file is written when the results
service that reads it is built (Scenario 12); until then the marks are in evaluation's `normalised_mark` table.

### results

| Event | v | Payload | Consumers |
|---|---|---|---|
| `ResultRevisionPrepared` | 1.0 | `examId, revision, previousRevision?, reason, publishAt, snapshotKey, meritHash, normalisationVersionId` | public-read |
| `ResultRevisionPublished` | 1.0 | `examId, revision, publishAt, changedCandidateIds[]? , affectedDepartments[]` | notification, public-read |
| `SelectionChanged` | 1.0 | `examId, revision, departmentId, added[], removed[], changed[]` | notification (department delivery) |

### notification

The notification service consumes `AllocationChanged` (built with Scenario 3): every version other than a base-run
seat creates one notification, id `{examId}:{candidateId}:AllocationChanged:{allocationVersion}` (FR-NOT-003; a
version older than one already notified is skipped), so a redelivered
or replayed event never notifies twice. Until the WhatsApp and SMS adapters (Scenario 13) it goes to a log sink.

It also keeps the operator alerts (built with Scenario 16). `SheetQuarantined` adds the sheet to the alert of its hub
and batch (`ops_alert`, one per `(kind, hub, batch)`), keyed by sheet and scan number, so a redelivery adds nothing;
a sheet new to the alert opens it again and clears its acknowledgement. `SheetQuarantineCleared` resolves every earlier
scan of the sheet; the alert is `RESOLVED` when none is left open. A clear that overtakes its quarantine is kept
(`sheet_cleared`), and the late quarantine is filed already resolved. Both take a per-sheet advisory lock, so the two
never miss each other.

| Event | v | Payload | Consumers |
|---|---|---|---|
| `NotificationDeliveryUpdated` | 1.0 | `notificationId, channel, status, at` | (reachability report) |
| `DepartmentDeliveryUpdated` | 1.0 | `deliveryId, departmentId, revision, status, attempts` | (admin) |

## 7. Job messages

Jobs are commands on `ph.jobs`, also enqueued through the outbox (rows with `job_queue` set to the target queue,
via `outbox.addJob`), so a job is never lost between "decided" and "enqueued". Jobs use the same envelope as events.

| Job | Queue | Body | Idempotency |
|---|---|---|---|
| `RunAllocation` | `allocation.runs` | `runId` | run status machine (computed, finalised and failed runs no-op); chunks commit with `written`, so a redelivery resumes; result hash must match on resume |
| `PublishAllocations` | `allocation.runs` | `runId` | queued on approval; batches commit with the run's `publish_cursor`, then `published_at` |
| `GenerateCard` | `cards.priority` / `cards.bulk` | `candidateId, cardVersion` | Aggregate `CardJob`/`{candidateId}:v{cardVersion}`, version = send number (1 at release, +1 per gap-checker resend). The worker claims the card (`QUEUED`/`GENERATING` → `GENERATING`; a `READY`, `FAILED` or superseded card → ack and skip), writes the PDF to the deterministic key `cards/{candidateId}/v{n}.pdf`, then sets `READY`, marks the job `DONE` and adds `AdmitCardReady` in one transaction, then acks |
| `IngestSheet` | `scan.ingest` | `sheetId` | Sent once per scan (aggregate version = `scan_no`): in the transaction that creates the logical sheet (unique key), so a resent sheet or batch queues nothing, and once more only when a rescan replaces a quarantined scan. `SheetAccepted` / `SheetQuarantined` carry the same version, so each scan has at most one outcome. The worker locks the sheet and acts only while it is `RECEIVED`: responses, `ACCEPTED` and `SheetAccepted` commit together, then the ack; a redelivery finds it `ACCEPTED` and does nothing |
| `ScoreChunk` | `scoring.chunks` | `runId, chunkNo` | Aggregate `ScoringChunk`/`{runId}:{chunkNo}`. The worker locks the chunk and acts only while it is `PENDING`: marks (unique per sheet and key version) and `SheetScored` events, then `DONE`, commit together before the ack. The chunk that leaves none `PENDING` (run row locked) scores any sheet the chunks missed, completes the run (`ScoringRunCompleted`) and, when its saga's runs are all complete, queues `Normalise` |
| `Normalise` | `scoring.chunks` | `sagaId` | Aggregate `Saga`/`sagaId`. Acts only while the saga is `NORMALISING`; one normalisation of an exam at a time (advisory lock). Writes a `normalisation_version`, its `normalised_mark` rows and `NormalisationComputed`, and ends the saga `DONE`, in one transaction |
| `SendNotification` | `notify.whatsapp` / `notify.sms` | `channelDeliveryId` | unique row; `SENDING` before call; vendor idempotency key = row id |
| `DeliverRevision` | `department.delivery` | `deliveryId` | delivery id header; department dedups |
| `QueryOrderStatus` | `payment.reconcile` | `orderId, attempt` (1, 2, … or `'late'`) | scheduled-job dedup key `reconcile:order:{id}:{attempt}`; answers recorded as gateway event `query:{orderId}:{status}` |
| `SendRefund` / `QueryRefundStatus` | `refund.reconcile` | `refundId, attempt` | scheduled-job dedup key `refund:{refundId}:{attempt}`; unique refund per source; `CONFIRMED` refund → ack and skip; one `REFUND` ledger row per refund |

## 8. Department notifications and verification

### 8.0 How the department message is built

1. results publishes `ResultRevisionPublished` (all revisions) and one `SelectionChanged` per department whose
   selections differ from the previous revision (for revision 1, every department with a selection).
2. notification, on `SelectionChanged`, reads the revision's selection list for that department from
   `ph-results/results/{exam}/rev{n}.jsonl.gz`, builds the body below (`selections` = full list for the department,
   `changes` = the event's `added/removed/changed`), and stores it once at `ph-notification/dept/{dept}/rev{n}.json`
   with a `department_delivery` row, in one transaction with the inbox entry.
3. The same stored body is used for every webhook attempt **and** for the pull API, so both paths return
   byte-identical content; only `X-Timestamp`/`X-Signature` are recomputed per send.
4. A department with no selection change in a revision gets no push for it; the pull API still lists every revision
   so its cursor stays continuous (with `selections` unchanged and empty `changes`).

### 8.1 Webhook

`POST {department.webhookUrl}` with JSON body:

```json
{
  "deliveryId": "0193b1c2-...",
  "examId": "SSRB-2026",
  "departmentId": "DEPT-PWD",
  "revision": 2,
  "previousRevision": 1,
  "publishedAt": "2026-12-20T10:00:00+05:30",
  "reason": "Shift S2 normalisation recomputed: wrong overall SD in revision 1",
  "selections": [
    { "postId": "PWD-AE", "rollNo": "SS26-0001234", "name": "A. K.", "rank": 41, "status": "SELECTED" }
  ],
  "changes": {
    "added":   [{ "postId": "PWD-AE", "rollNo": "SS26-0004321", "rank": 47 }],
    "removed": [{ "postId": "PWD-AE", "rollNo": "SS26-0009876", "previousRank": 48, "status": "WITHDRAWN" }],
    "changed": [{ "postId": "PWD-AE", "rollNo": "SS26-0001234", "previousRank": 39, "rank": 41 }]
  }
}
```

Headers:

| Header | Value |
|---|---|
| `X-Delivery-Id` | UUID, stable across retries of the same message |
| `X-Timestamp` | Unix seconds at **send** time (re-signed on each attempt) |
| `X-Revision` | Revision number |
| `X-Signature` | `v1=` + hex(HMAC-SHA256(secret, `{X-Timestamp}.{raw body}`)) |
| `traceparent` | W3C trace context |

### 8.2 How a department verifies

1. Read the raw request body bytes before any JSON parsing.
2. Reject if `|now − X-Timestamp| > 300` seconds (replay window).
3. Compute `HMAC-SHA256(department_secret, X-Timestamp + "." + rawBody)`; compare with the `v1=` value using a
   constant-time comparison. Reject on mismatch.
4. If `X-Delivery-Id` was already processed, return `200` and do nothing else (dedup).
5. Apply revisions in order: if `previousRevision` is not the last one you hold, call the pull API (§8.3) to fill
   the gap first.
6. Respond `2xx` only after durably storing the message. Any other response, or a timeout of 10 s, is retried.
7. Optionally `POST /departments/{id}/acks` with the revision (also accepted implicitly from a `2xx`).

Reference verifier: `simulators/department/src/verify.ts` (used by the simulator and its tests).

### 8.3 Pull API (catch-up)

`GET /api/v1/departments/{departmentId}/revisions?after={revision}` returns revisions after the cursor, each with
the same body as the webhook, signed the same way in the response headers. A department that was down for a day
calls this once on recovery (Scenario 14). See `openapi.yaml`.

### 8.4 Retry

Back-off on the platform clock: 1 min, 5 min, 15 min, 1 h, then hourly, up to 72 h after the first attempt; then
`GAVE_UP` and an alert. Pending deliveries survive restarts (they are rows, not in-memory timers). A department
that is down receives the **latest** state on recovery: each revision is delivered in order, never skipped.

## 9. Tracing

- The gateway accepts or creates a W3C `traceparent` for every request and passes it to the service.
- Every outbox row stores `trace_id`; the relay sets the `traceparent` header; `consume()` restores it into the
  async context so logs and new events carry the same trace id.
- Jobs carry the trace of the action that created them (e.g. the bulk release request), plus their own span id.
- Simulators echo `traceparent` on callbacks.
- `GET /api/v1/admin/trace/{traceId}` (history) lists every event with that trace across services, in order.
