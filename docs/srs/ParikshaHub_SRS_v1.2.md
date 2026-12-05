*A recruitment examination platform covering application, payment,
allocation, admit cards, answer-sheet processing, evaluation,
objections, results and notifications.*

Prepared as the implementation baseline for the Algohire Technologies
Software Engineer (Full Stack) take-home assessment.

# Document Control

| **Item**        | **Value**                                                                                                                                              |
|-----------------|--------------------------------------------------------------------------------------------------------------------------------------------------------|
| Document        | ParikshaHub Software Requirements Specification                                                                                                        |
| Version         | 1.2                                                                                                                                                    |
| Status          | Final implementation baseline. Every invariant and scenario in the brief is mapped to requirements (Section 16). Open questions resolved (Section 17). |
| Source baseline | Algohire Technologies Take-home Assessment: Software Engineer (Full Stack), 10 pages                                                                   |
| Audience        | Engineering, QA, board stakeholders and assessment reviewers                                                                                           |

## Revision History

| **Version** | **Date**   | **Change**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|-------------|------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| 1.0         | 5 Dec 2026 | Initial SRS based on the assessment brief and the application correction-window decision.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 1.1         | 5 Dec 2026 | Editable fields, nearby-district fallback, accessible-seat rules, evaluation gate, configurable fee waiver, retention periods, per-exam publication time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 1.2         | 5 Dec 2026 | Review fixes. Restored signed department notifications (HMAC). Photo stays candidate-editable after the correction deadline until a pre-exam cutoff, with priority card regeneration (Scenario 5, D-08). Notifications use SMS and WhatsApp only. Admit card shows full identity details and government photo-ID proof. Added supporting-document uploads at registration (Section 6.2A). Resolved notification throughput with a WhatsApp-first channel plan. Split the manual-review gate by stage and added terminal sheet states. Specified the allocation algorithm, two-pass accessibility and delta runs for cancellations. Added payment, refund and objection state machines. Defined public QR content without photos. Added posts and selection rules, normalisation arithmetic, controllable clock, performance targets, API surface, full event catalogue and versioning, data model and constraints, conflicts register, build order and traceability matrix. |

## How to Read This SRS

**Must** marks a requirement the system shall meet. Every requirement
derived from the brief is Must; v1.2 does not relax any of them.

Each requirement also carries a **build level** that sets the order of
work, not its importance:

| **Tag** | **Meaning**                                                                  |
|---------|------------------------------------------------------------------------------|
| L0      | Foundation that every scenario depends on (platform, outbox, clock, tracing) |
| L1      | Needed for the brief’s Minimum level (Scenarios 1, 2, 4, 7, 10)              |
| L2      | Needed for the Strong level (Scenarios 3, 5, 9, 11, 12, 13, 16)              |
| L3      | Needed for the Outstanding level (Scenarios 6, 8, 14, 15, 17, 18)            |
| PB      | Project-owner business policy beyond the brief; built after L1, kept minimal |

**Decision D-nn** entries record how a conflict or open question in the
brief was resolved (Section 4).

# 1. Introduction

## 1.1 Purpose

This document defines the functional and non-functional requirements for
ParikshaHub. ParikshaHub runs a fictional state recruitment board’s
written examination from application to final selection and department
notification.

## 1.2 Product Vision

ParikshaHub shall provide a reliable, auditable and scalable examination
lifecycle. It shall preserve correctness under duplicate messages,
retries, worker crashes, delayed or out-of-order events, network
failures and peak traffic. It shall not repeat last year’s failures:
double fee charges, overfilled centres, stale admit-card photos,
inconsistently applied answer keys, a results outage, and duplicate or
missing SMS.

## 1.3 Scope

- Candidate registration and application, including supporting-document
  uploads, a two-day correction window and post preferences.
- Examination fee collection, full fee waivers, and objection fees and
  refunds.
- Deterministic centre and shift allocation with capacity and
  accessibility constraints, including centre cancellation.
- Admit-card generation, storage, download, and public QR verification.
- Scanning-hub batch uploads, answer-sheet ingestion, attendance
  reconciliation and manual review.
- Versioned answer keys, objections, scoring, re-scoring and
  normalisation.
- Merit list, post selection, timed result publication and numbered
  result revisions.
- Candidate notifications (WhatsApp and SMS) and signed department
  notifications.
- Administration, audit history, observability, simulators, scenario
  runner, load test and automated tests.

## 1.4 Out of Scope

- Real payment gateway, SMS, WhatsApp, scanning-hub or department
  integrations. Simulators replace them.
- Legal verification of uploaded documents against issuing authorities,
  reservation and category quotas, eligibility and qualification rules.
  Documents are collected, stored and reviewable; their authenticity
  checks are a board process.
- Question-paper authoring and paper-security procedures.
- Real identity-provider integration and identity proofing. Demo logins
  are provided per role.
- Production disaster recovery beyond the targets in Section 9.6.
  Statutory privacy obligations are to be confirmed with the board.

# 2. Stakeholders and User Classes

| **Actor**                                | **Responsibilities**                                                                                                | **Access boundary**                                          |
|------------------------------------------|---------------------------------------------------------------------------------------------------------------------|--------------------------------------------------------------|
| Candidate                                | Apply, pay, correct application, download admit card, file objections, view result and revision history             | Own records only                                             |
| Board administrator                      | Configure exams, windows, centres, shifts, posts, proximity policy, publication time; publish results and revisions | Administrative functions per permission                      |
| Controller of examinations               | Run and approve allocation, cancel centres, resolve allocation and attendance exceptions                            | Examination operations                                       |
| Finance operator                         | Reconcile payments, objection fees and refunds                                                                      | Financial records; no answer sheets                          |
| Subject expert                           | Decide objections; approve answer-key versions                                                                      | Assigned questions and key workflow                          |
| Evaluation operator                      | Resolve manual-review sheets and attendance conflicts                                                               | Assigned review queues; sheet images only for assigned tasks |
| Scanning hub (system)                    | Upload batches; resume uploads; send attendance                                                                     | Own hub and batches only                                     |
| Invigilator                              | Verify the candidate at the centre against the admit card, photo and original photo-ID                              | Cards for own centre and shift only                          |
| Helpdesk operator                        | Explain admit-card status and mark changes                                                                          | Masked, audited view (D-11)                                  |
| Recruiting department (system and users) | Receive signed selection lists and revisions; pull missed updates                                                   | Own posts only                                               |

Demo data shall include one login per role.

# 3. Operating Context and Scale

| **Dimension**   | **Baseline from the brief**                                                                                       |
|-----------------|-------------------------------------------------------------------------------------------------------------------|
| Applicants      | About 9 lakh (900,000)                                                                                            |
| Posts           | About 3,200 per year, across about 40 recruiting departments                                                      |
| Centres         | 450, across 30 districts                                                                                          |
| Capacity        | 200 to 1,200 seats per centre, **per shift** (invariant 2 is per centre and shift)                                |
| Schedule        | 3 shifts over 2 days; a different 150-question paper per shift                                                    |
| Seat supply     | About 450 × 700 average × 3 shifts ≈ 9.45 lakh seats, about 95% utilisation. Fallback paths are normal, not rare. |
| Fee             | ₹500; full waiver for eligible applicants                                                                         |
| Admit cards     | About 9 lakh downloads in the 48 hours after release                                                              |
| Scanning        | 30 district hubs; about 2 lakh sheet images per night, over poor networks                                         |
| Result day      | About 20 lakh lookups in the first hour; about 9 lakh notifications within 30 minutes of publication              |
| SMS vendor      | 100 messages a second; about 2% silently dropped                                                                  |
| WhatsApp vendor | More reliable, more expensive; delivery receipts arrive late                                                      |

# 4. Conflicts and Decisions

The brief states that some stakeholder needs pull against each other.
Each conflict and open question found is recorded here with its
decision. Requirements in Section 5 implement them.

| **ID** | **Conflict or open question**                                                                                            | **Decision**                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|--------|--------------------------------------------------------------------------------------------------------------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| D-01   | Notify 9 lakh in 30 minutes vs SMS at 100/s (1.8 lakh in 30 min) vs WhatsApp cost                                        | Two channels only: WhatsApp and SMS. WhatsApp is the primary bulk channel (it carries about 80% of the load within 30 minutes); SMS at 100/s runs in parallel for the rest, and each channel is the fallback for the other. Target: a first attempt to every candidate within 30 minutes. The mobile number given at application is assumed reachable on both channels, as Scenario 13 implies (“reached another way”). Throughput and cost are in the operations document. |
| D-02   | “Silently drops 2%” vs “never the same notification twice on a channel”                                                  | A notification is presumed undelivered when no delivery receipt arrives within a configurable window (default SMS 10 min, WhatsApp 20 min). A presumed-undelivered notification is never re-sent on the same channel; it falls back to the other channel. A late receipt that arrives after fallback is recorded; a second channel is allowed by invariant 9.                                                                                                               |
| D-03   | “Every accessibility need met” vs a fixed accessible pool and fallback                                                   | Ground-floor seats and scribe slots are data per centre-shift (default seed: 30 ground-floor seats, of which up to 10 scribe slots). Accessibility candidates are allocated first, across all districts (pass 1). Only then are unused accessible seats released to general candidates (pass 2).                                                                                                                                                                            |
| D-04   | Re-run gives identical result vs move only those who must move after a cancellation                                      | Allocation is a base run followed by numbered delta runs. Each run is a pure function of its inputs. Deltas place affected candidates only into free seats and never move anyone else. Replaying base + deltas reproduces the same state.                                                                                                                                                                                                                                   |
| D-05   | Scoring should not wait for manual review vs normalisation and publication need complete data                            | Raw scoring never waits. A shift’s normalisation statistics are frozen only when that shift has no open review items or attendance conflicts. Publication waits for all shifts.                                                                                                                                                                                                                                                                                             |
| D-06   | A sheet that never arrives or can never be read would block publication forever                                          | Terminal states `MISSING_SHEET` and `UNRESOLVABLE` require a board decision with a reason. Such candidates get no score and are listed in the publication report.                                                                                                                                                                                                                                                                                                           |
| D-07   | QR anyone can check vs nobody sees another candidate’s photo                                                             | The printed admit card carries full identity details (FR-CARD-001), because only its owner can download it. The public QR check returns only validity, card version, masked name, centre and shift; no photo, date of birth or ID details. Authenticated invigilators of that centre and shift see the full identity record to match the person at the gate.                                                                                                                |
| D-08   | Correction deadline locks the application vs Scenario 5 (a candidate updates their photo after their card was generated) | The photo is exempt from the correction-deadline lock. A candidate may update their own photo until a configurable photo cutoff (default 48 hours before their shift starts). Each update after a card exists supersedes that card and regenerates only that card on the priority queue, ahead of the bulk run. All other fields stay locked at the correction deadline.                                                                                                    |
| D-09   | A published result must never be wrong vs corrections must be possible                                                   | Publication is gated on completeness and a pre-publication verification run (D-05, FR-RES-003). Corrections after publication are numbered revisions with reasons, never in-place edits.                                                                                                                                                                                                                                                                                    |
| D-10   | Two payment orders for one application may both succeed after a timeout                                                  | One open order per fee obligation. A new order is refused until the old order is resolved by status query. Any second success is refunded automatically and logged.                                                                                                                                                                                                                                                                                                         |
| D-11   | Invariant 10 (“no one sees another candidate’s details”) vs helpdesk support                                             | Helpdesk sees masked contact details and status only, never photos or sheets. Every helpdesk read is audited. Staff access to sheets is limited to assigned review tasks.                                                                                                                                                                                                                                                                                                   |
| D-12   | Departments need selections at once, even if their server was down                                                       | Push signed webhooks with retries, plus a pull API with a cursor so a department can catch up on missed revisions.                                                                                                                                                                                                                                                                                                                                                          |
| D-13   | Callback and status query disagree                                                                                       | A successful status query or verified success callback is authoritative. `SUCCESS` is terminal. A late `FAILED` after `SUCCESS` is logged and ignored. A `FAILED` order may become `SUCCESS` when a late success arrives.                                                                                                                                                                                                                                                   |
| D-14   | How selected candidates map to departments and posts (not given)                                                         | Each candidate ranks up to 5 posts. Posts carry vacancy counts. Selection walks the merit list in order and gives each candidate their highest-ranked post with a vacancy.                                                                                                                                                                                                                                                                                                  |
| D-15   | Which candidates count for “application time”                                                                            | Allocation order uses the original submission time. Corrections do not change it. Only applications with fee `PAID` or `WAIVED` are allocated.                                                                                                                                                                                                                                                                                                                              |
| D-16   | Moving a candidate to another shift after cancellation                                                                   | Allowed. Same shift in the same district is tried first, then other shifts in the same district, then the candidate’s other preferences, then nearby districts.                                                                                                                                                                                                                                                                                                             |
| D-17   | Wrong answer on a dropped question                                                                                       | It counts as neither wrong nor right for the tie-break; every candidate gets +1 for that question.                                                                                                                                                                                                                                                                                                                                                                          |

# 5. Business Rules

## 5.1 Application and Correction Window \[PB\]

- New applications are accepted until the initial deadline. The
  correction window then runs for two calendar days (configurable
  date-times with an explicit timezone).
- During the correction window a candidate may edit every field except
  name, date of birth and mobile number. The backend enforces this
  deny-list.
- After the correction deadline every candidate-initiated edit is
  rejected, except photo updates (5.2).
- A request that commits after a deadline is rejected even if it started
  before it. The authoritative time is the platform clock (FR-TIME-001).
- Payment records cannot be changed by candidate edits.
- Every accepted change is audited with actor, time, fields and masked
  before/after values.

## 5.2 Photo Changes \[Must · L2\]

- A candidate may update their own photo until the photo cutoff (default
  48 hours before their shift starts), including after the correction
  deadline and after their card was generated (D-08).
- Photo updates are validated like the original photo (type, size, face
  present) and audited with before/after object keys.
- Each update increments the photo version and emits
  `CandidatePhotoChanged`. If a card exists, the admit-card service
  supersedes it at once (old QR shows invalid) and enqueues only that
  candidate’s card on the priority queue, ahead of the bulk run
  (Scenario 5).
- Updates after the photo cutoff are rejected.
- The candidate is notified once per photo version.

## 5.3 Fee and Payment

- The exam fee is ₹500. A full waiver applies when the application’s
  `feeWaiver` flag is set under configurable board rules (initial
  assumption: SC and ST categories). A waived application is `WAIVED`
  with no order.
- One fee obligation per application. At most one successful charge per
  obligation (D-10).
- Objection fee: ₹100 per question objection, under the same order and
  reconciliation rules.

## 5.4 Allocation

The allocation algorithm is defined in Section 6.5. Summary:
total-ordered serial assignment by preference and submission time, two
passes for accessibility, versioned proximity policy for fallback,
administrator queue as the last resort, never overbooking.

## 5.5 Scoring and Merit

- Correct +1, wrong −0.25, blank 0.
- More than one bubble marked on one question is treated as wrong,
  unless the key accepts every marked option (then correct).
- A dropped question gives every candidate +1, regardless of response
  (D-17).
- A question with several correct answers accepts any one of them.
- Normalisation and ranking arithmetic is defined in FR-SCORE-008.
- Merit: normalised mark descending, then fewer wrong answers, then
  earlier date of birth, then lower application ID (a total order).

# 6. Functional Requirements

## 6.1 Time, Identity and Authorization

**FR-TIME-001 \[Must · L0\]** The platform shall read time from a single
clock service. In test and demo modes the clock can be set, frozen and
advanced through an authenticated control API. Every deadline,
publication gate, receipt window and retry timer shall use it.

**FR-AUTH-001 \[Must · L0\]** Users shall authenticate before accessing
protected functions. Demo mode provides one login per role.

**FR-AUTH-002 \[Must · L0\]** Role-based authorization shall cover every
role in Section 2.

**FR-AUTH-003 \[Must · L0\]** A candidate shall access only their own
application, payment, admit card, objections, marks and results. Object
IDs in candidate APIs shall be checked against the session’s candidate.

**FR-AUTH-004 \[Must · L2\]** Department users and endpoints shall
access only selections for their own posts.

**FR-AUTH-005 \[Must · L1\]** Privileged actions (answer-key approval,
allocation approval, centre cancellation, publication, revision, manual
review outcomes, board decisions on terminal sheet states) shall be
permission-checked and audited.

**FR-AUTH-006 \[Must · L0\]** Passwords shall be stored with a slow
salted hash. Sessions shall expire. Login and public lookup endpoints
shall be rate limited.

**FR-AUTH-007 \[Must · L0\]** Service-to-service calls and simulator
callbacks shall be authenticated (signed tokens or HMAC).

## 6.2 Application \[PB, except where tagged\]

**FR-APP-001 \[Must · L1\]** A candidate shall create an application and
receive a unique application ID and roll number.

**FR-APP-002 \[Must · L1\]** The application shall capture identity and
contact details (name, date of birth, gender, father’s or mother’s
name), photo, signature image, one government photo-ID (type from a
configured list such as Aadhaar, Voter ID, PAN, Passport or Driving
Licence, and its number), three ranked district preferences, up to five
ranked post preferences, accessibility needs (ground-floor seat,
scribe), WhatsApp-capable flag and fee-waiver eligibility.

**FR-APP-003 \[Must · L1\]** Mandatory fields shall be validated before
submission. Photo uploads shall be type- and size-checked (NFR-SEC-005).

**FR-APP-004 \[Must · PB\]** New submissions shall be accepted only
before the initial deadline.

**FR-APP-005 \[Must · PB\]** After the initial deadline, the correction
window shall open for submitted applications.

**FR-APP-006 \[Must · PB\]** During the correction window all fields
except name, date of birth and mobile number may change.

**FR-APP-007 \[Must · PB\]** After the correction deadline every
candidate edit shall be rejected, except photo updates before the photo
cutoff (FR-APP-013).

**FR-APP-008 \[Must · PB\]** Window checks shall use the platform clock
at commit time.

**FR-APP-009 \[Must · PB\]** Every accepted change shall be audited with
masked before/after values.

**FR-APP-010 \[Must · L1\]** Candidate edits shall never change payment
orders, gateway references or ledger entries.

**FR-APP-011 \[Must · PB\]** The candidate shall see application status
and deadlines.

**FR-APP-012 \[Must · L1\]** The original submission time shall be
stored immutably and used for allocation order (D-15).

**FR-APP-013 \[Must · L2\]** A candidate may update their photo until
the photo cutoff, including after the correction deadline and after
their card was generated (Section 5.2, D-08).

**FR-APP-015 \[Must · PB\]** The application shall collect supporting
documents as defined in Section 6.2A.

**FR-APP-014 \[Must · L1\]** The government ID number shall be stored
encrypted and shown only masked (last 4 characters) everywhere outside
the encrypted store, including the admit card.

## 6.2A Supporting Documents \[Must · PB\]

**FR-DOC-001** The board shall configure, per exam, the document types
and when each is required:

| **Document type**                     | **Required when**                                | **Purpose**                              |
|---------------------------------------|--------------------------------------------------|------------------------------------------|
| 10th class marks memo / certificate   | Always                                           | Proof of name and date of birth          |
| Educational qualification certificate | When the post requires it                        | Eligibility evidence                     |
| Caste / community certificate         | Candidate claims SC, ST or another category      | Fee waiver (A-08) and category record    |
| Disability certificate                | Candidate requests a ground-floor seat or scribe | Accessibility allocation (D-03)          |
| Government photo-ID copy              | Always                                           | Matches the ID printed on the admit card |
| Other (configurable)                  | As configured                                    | Board-defined                            |

**FR-DOC-002** Submission shall be refused until every required document
for the candidate’s declared claims is uploaded.

**FR-DOC-003** Accepted formats are PDF, JPG and PNG, up to 2 MB per
file (configurable). Each file is checked for type by content (not
extension), size, page count and that it opens; files that fail are
rejected with a reason.

**FR-DOC-004** Uploads go straight to object storage through a presigned
upload URL, under `docs/{applicationId}/{type}/v{n}`, with a SHA-256
checksum recorded. Database rows hold metadata only.

**FR-DOC-005** Uploads shall be resumable and idempotent: re-sending the
same file with the same checksum creates no new version.

**FR-DOC-006** During the correction window a candidate may replace any
document; each replacement is a new version, the old version is
retained, and the change is audited. After the correction deadline,
documents are read-only for the candidate.

**FR-DOC-007** Documents are private: visible only to the candidate and
to board staff with the document-review permission. Every staff view is
audited. Documents never appear in public endpoints, helpdesk views or
department messages (invariant 10).

**FR-DOC-008** Board staff may mark each document `PENDING_REVIEW`,
`ACCEPTED` or `REJECTED` with a reason. A rejected caste certificate
removes the fee waiver and creates a ₹500 fee obligation, notified once.
A rejected disability certificate is raised to the controller before
allocation is frozen. Review is optional for the assessment baseline and
does not block allocation unless the board configures it to.

**FR-DOC-009** Storage sizing: about 9 lakh applicants × 3 documents ×
0.5 MB ≈ 1.4 TB, recorded in the operations document.

## 6.3 Payment, Waiver and Refunds

**FR-PAY-001 \[Must · L1\]** The system shall compute the fee
obligation: ₹500, or `WAIVED` for eligible applicants.

**FR-PAY-002 \[Must · L1\]** Each payment attempt shall be an order with
a unique order ID sent to the gateway as its idempotency key.

**FR-PAY-003 \[Must · L1\]** Only one order per obligation may be open
(`CREATED` or `PENDING`). A new order shall be refused until the open
order resolves through status query or expiry (D-10).

**FR-PAY-004 \[Must · L1\]** Orders shall follow this state machine.
Transitions are idempotent and keyed by (order ID, gateway event ID).

| **From** | **Event**                                                                      | **To**                                        |
|----------|--------------------------------------------------------------------------------|-----------------------------------------------|
| CREATED  | Redirected to gateway                                                          | PENDING                                       |
| PENDING  | Verified success callback or status query = success                            | SUCCESS (terminal)                            |
| PENDING  | Gateway timeout                                                                | PENDING (schedule status query with back-off) |
| PENDING  | Status query = failed, or order expiry (default 30 min) with query = not found | FAILED                                        |
| FAILED   | Late verified success callback or status query = success                       | SUCCESS, then FR-PAY-006 applies              |
| SUCCESS  | Any repeat or late callback                                                    | No change; logged                             |

**FR-PAY-005 \[Must · L1\]** Callback signatures shall be verified.
Callbacks shall be stored raw before processing, and processed exactly
once per gateway event ID.

**FR-PAY-006 \[Must · L1\]** If a second order for the same obligation
reaches SUCCESS, the system shall issue an automatic refund for it and
raise a reconciliation alert. The obligation’s ledger shows one net
charge.

**FR-PAY-007 \[Must · L1\]** A timeout alone shall never be treated as
success or failure.

**FR-PAY-008 \[Must · L1\]** A reconciliation worker shall query the
gateway for every order PENDING longer than a threshold, and for every
FAILED order once more after 2 hours, to catch late successes.

**FR-PAY-009 \[Must · L1\]** The ledger shall be append-only. The
obligation becomes `PAID` exactly once, emitting `FeePaid` exactly once
through the outbox.

**FR-REF-001 \[Must · L2\]** Refunds shall have their own state machine:
`REQUESTED → SENT → CONFIRMED`, with `FAILED_RETRYABLE` and status-query
reconciliation. The refund idempotency key is the source (objection ID
or duplicate order ID). A database unique constraint allows one refund
per source.

## 6.4 Centres and Shifts

**FR-CENT-001 \[Must · L1\]** Authorized staff shall maintain districts,
centres, shifts and per centre-shift capacity: general seats,
ground-floor seats and scribe slots.

**FR-CENT-002 \[Must · L1\]** Capacity values shall be validated
(positive, accessible seats ≤ total). Cancelled or inactive centres
shall receive no allocations.

**FR-CENT-003 \[Must · L2\]** A centre (or a centre-shift) may be
cancelled with a reason and effective time, emitting `CentreCancelled`.

**FR-CENT-004 \[Must · L1\]** Capacity and configuration changes shall
be versioned and audited.

**FR-CENT-005 \[Must · L1\]** A versioned proximity policy shall list,
for each district, an ordered list of nearby districts.

## 6.5 Allocation

**FR-ALLOC-001 \[Must · L1\]** Input to a base run is a frozen snapshot:
eligible applications (fee `PAID` or `WAIVED`), centre-shift capacities,
proximity policy version and algorithm version. The snapshot hash is
recorded.

**FR-ALLOC-002 \[Must · L1\]** The base run shall be deterministic:

1.  Sort candidates by (original submission time, application ID).
2.  **Pass 1:** for candidates with accessibility needs, in sorted
    order, assign the first centre-shift with a free ground-floor seat
    (and a scribe slot when needed), searching preference 1, 2, 3, then
    the proximity list. Within a district, centres are tried in
    centre-code order and shifts in shift order.
3.  Unused ground-floor seats are released to general capacity.
4.  **Pass 2:** for all other candidates, in sorted order, the same
    search over general seats.
5.  Candidates with no seat go to the administrator resolution queue
    with a reason code (`NO_ACCESSIBLE_SEAT`, `NO_SEAT_IN_RANGE`).

**FR-ALLOC-003 \[Must · L1\]** Capacity shall never be exceeded under
concurrent workers. Each centre-shift holds an `allocated` counter with
a database `CHECK (allocated <= capacity)`; seat claims run in one
transaction with the allocation insert.

**FR-ALLOC-004 \[Must · L1\]** Each candidate shall have exactly one
active allocation, enforced by a partial unique index on (candidate,
exam) where active.

**FR-ALLOC-005 \[Must · L1\]** Running the same snapshot with the same
algorithm version shall produce a byte-identical allocation (compared by
a result hash).

**FR-ALLOC-006 \[Must · L1\]** Each run records run ID, type (base or
delta), snapshot hash, algorithm version, parent run and result hash.

**FR-ALLOC-007 \[Must · L1\]** Re-submitting a finalized run shall be a
no-op. A new base run after finalization requires explicit controller
approval.

**FR-ALLOC-008 \[Must · L2\]** On `CentreCancelled`, a delta run shall
move only the candidates of the cancelled centre-shift. It places them,
in the base sort order, into free seats using D-16 order, and never
moves any other candidate. Accessibility candidates are placed first.

**FR-ALLOC-009 \[Must · L1\]** Unallocated candidates shall be listed
with reason codes in an exception queue. Administrator resolutions are
recorded as delta runs.

**FR-ALLOC-010 \[Must · L2\]** Every change in a candidate’s allocation
shall emit `AllocationChanged` (versioned), which drives card reissue
and one notification per allocation version.

## 6.6 Admit Cards and QR Verification

**FR-CARD-001 \[Must · L1\]** One admit-card PDF per allocated
candidate, showing: photo and signature; full name; date of birth;
gender; father’s or mother’s name; roll number and application ID;
government photo-ID type and masked number; exam date, shift, reporting
and gate-closing time; centre name and full address; accessibility
arrangements (ground-floor seat, scribe) where applicable; card version;
and the QR code. It shall instruct the candidate to bring the original
of the same photo-ID.

**FR-CARD-001A \[Must · L1\]** The card shall be regenerated when any
field printed on it changes; after the correction deadline only the
photo and the allocation can change.

**FR-CARD-002 \[Must · L1\]** Generation runs in workers fed by a queue,
one job per (candidate, card version).

**FR-CARD-003 \[Must · L1\]** Card status per candidate: `PENDING`,
`QUEUED`, `GENERATING`, `READY`, `FAILED`, `SUPERSEDED`, `WITHDRAWN`.

**FR-CARD-004 \[Must · L1\]** PDFs shall be stored in object storage
under a deterministic key `cards/{candidateId}/v{version}.pdf`.

**FR-CARD-005 \[Must · L1\]** A killed worker shall leave no gap and no
duplicate. Jobs are acknowledged only after the object is written and
the status row is committed. A retry overwrites the same deterministic
key. A reconciler compares allocated candidates with READY cards and
re-enqueues gaps.

**FR-CARD-006 \[Must · L2\]** A change of photo version, allocation
version or any printed field shall supersede the current card and
enqueue only that candidate’s card on the priority queue.

**FR-CARD-007 \[Must · L2\]** A superseded or withdrawn card shall show
as invalid in the QR check, the download page and the invigilator view,
within 60 seconds of the change.

**FR-CARD-008 \[Must · L2\]** The priority queue shall be served before
the bulk queue (separate queues, priority consumers first).

**FR-CARD-009 \[Must · L3\]** During bulk generation a candidate shall
see their card status and approximate queue position from a read model.
The status endpoint shall stay responsive (NFR-PERF targets) with no
database scans.

**FR-CARD-010 \[Must · L2\]** The QR code shall carry an unguessable
signed token (not the roll number). The public check returns: valid or
invalid, card version, masked name (first letter and last name initial),
centre and shift. It shall not return a photo, date of birth, ID details
or other personal details (D-07).

**FR-CARD-011 \[Must · L2\]** Authenticated invigilators of the card’s
centre and shift may scan the QR code to see the full identity record
(photo, name, date of birth, ID type and masked number) and confirm the
card is the current version, then match it against the original
photo-ID. The check is logged as attendance evidence.

**FR-CARD-012 \[Must · L1\]** Downloads shall be served through
short-lived presigned URLs, only to the card’s owner.

## 6.7 Answer-Sheet Ingestion

**FR-SCAN-001 \[Must · L1\]** A hub opens an upload session for a batch,
declaring a manifest: batch ID, sheet count and per-sheet checksum and
sheet key.

**FR-SCAN-002 \[Must · L1\]** Uploads shall be resumable. Sheets (or S3
multipart parts) already accepted are acknowledged and skipped on
resume. The session can be queried for what is missing.

**FR-SCAN-003 \[Must · L1\]** The logical sheet key is (exam, shift,
roll number, sheet serial). A unique constraint prevents duplicate
logical sheets. The same key with the same checksum is a no-op. The same
key with a different checksum is a conflict sent to review, never a
silent overwrite.

**FR-SCAN-004 \[Must · L1\]** A re-uploaded batch shall create no new
sheets and no new scoring jobs.

**FR-SCAN-005 \[Must · L2\]** A corrupt image (checksum mismatch,
undecodable) shall be quarantined, the batch shall continue, and an
alert shall name the hub, batch and sheet. Poison messages go to a
dead-letter queue after bounded retries.

**FR-SCAN-006 \[Must · L3\]** Sheets whose roll number or responses
cannot be read by machine shall go to a manual-review queue.

**FR-SCAN-007 \[Must · L1\]** Each sheet keeps its image object key,
checksum, hub, batch, upload time and processing history.

**FR-SCAN-008 \[Must · L1\]** A batch is complete when every manifest
entry is accepted. Sheets present in attendance but in no batch are
flagged `MISSING_SHEET_SUSPECTED` and alerted.

**FR-SCAN-009 \[Must · L1\]** Recognised responses shall be stored per
question (`SheetResponse`) so re-scoring never re-reads images.

## 6.8 Attendance

**FR-ATT-001 \[Must · L3\]** Attendance records shall be accepted late
and in any order, each with a record ID, effective time and source.

**FR-ATT-002 \[Must · L3\]** Ingestion shall be idempotent by record ID.

**FR-ATT-003 \[Must · L3\]** A sheet for a candidate recorded absent
shall be flagged `ABSENT_WITH_SHEET` and not scored.

**FR-ATT-004 \[Must · L3\]** If an absent record arrives after the sheet
was scored, the mark shall be withdrawn and the sheet flagged.

**FR-ATT-005 \[Must · L3\]** Conflicting records for one candidate
(present and absent) resolve by latest effective time and are raised for
evaluation-operator review. Open conflicts block that shift’s
normalisation (D-05).

**FR-ATT-006 \[Must · L3\]** Source, received time and effective time
are kept for audit.

## 6.9 Answer Keys and Objections

**FR-KEY-001 \[Must · L1\]** Answer keys are versioned data per shift
paper: each question lists accepted options and a dropped flag.

**FR-KEY-002 \[Must · L1\]** A question may have several accepted
options.

**FR-KEY-003 \[Must · L1\]** A dropped question gives every candidate
+1.

**FR-KEY-004 \[Must · L1\]** Publishing a key creates an immutable
numbered version with a reason. States: `PROVISIONAL`, `REVISED`,
`FINAL`. Exactly one FINAL version per shift.

**FR-KEY-005 \[Must · L1\]** A key version change shall compute the
questions changed and enqueue re-scoring for every sheet of the affected
shift.

**FR-KEY-006 \[Must · L1\]** A key version applies to all shifts it
names atomically, so no shift is left on an old key (last year’s
failure). The publication gate checks every shift is scored against its
FINAL key.

**FR-OBJ-001 \[Must · L2\]** Candidates may object to a question of
their own shift during the objection window, with a reason. One
objection per candidate per question.

**FR-OBJ-002 \[Must · L2\]** Each objection requires a ₹100 order under
the payment rules. An unpaid objection is not reviewed.

**FR-OBJ-003 \[Must · L2\]** Subject experts decide per question:
`UPHELD_ANSWER_CHANGED`, `UPHELD_OPTION_ADDED`, `UPHELD_DROPPED` or
`REJECTED`, with a reason.

**FR-OBJ-004 \[Must · L2\]** An upheld decision on a question refunds
every paid objection to that question exactly once (FR-REF-001).

**FR-OBJ-005 \[Must · L2\]** The system shall handle 12,000 paid
objections with all refunds reconciled within 1 hour of the decision
batch.

## 6.10 Scoring and Normalisation

**FR-SCORE-001 \[Must · L1\]** Raw marks follow Section 5.5.

**FR-SCORE-002 \[Must · L1\]** Each mark records sheet ID, image
checksum, key version, scoring-rule version, scoring run and the
per-question outcome.

**FR-SCORE-003 \[Must · L1\]** A sheet is scored at most once per key
version (unique constraint on sheet ID and key version). Retries are
no-ops.

**FR-SCORE-004 \[Must · L2\]** Scoring and re-scoring runs shall survive
a worker crash: work is chunked, chunks are acknowledged after commit,
and the run tracks completed chunks.

**FR-SCORE-005 \[Must · L1\]** Re-scoring after a key revision shall
produce new mark rows; old rows remain for history.

**FR-SCORE-006 \[Must · L1\]** Raw scoring shall not wait for manual
review (D-05).

**FR-SCORE-007 \[Must · L1\]** Shift normalisation is frozen only when
the shift has no open review tasks, attendance conflicts or unscored
expected sheets. Expected sheets are candidates marked present.

**FR-SCORE-008 \[Must · L1\]** Normalisation arithmetic:

- Population for a shift: candidates with a final raw mark in that
  shift. Absent, flagged and terminal-state candidates are excluded.
- Shift mean and shift standard deviation: population statistics (divide
  by N, not N−1) of raw marks. The brief’s formula is applied to every
  candidate in the shift, the whole population rather than a sample, so
  the population form is the correct reading.
- Overall mean and overall SD: population statistics of raw marks across
  all three shifts’ populations.
- normalised = (raw − shift mean) ÷ shift SD × overall SD + overall
  mean.
- All arithmetic in exact decimal; only the final value is rounded, to 2
  decimal places as the brief states, using half-up rounding (the
  conventional rule for published marks).
- If a shift’s SD is 0, normalised = overall mean, and an alert is
  raised.

**FR-SCORE-009 \[Must · L1\]** Each normalisation run is a
`NormalisationVersion` recording its inputs, statistics, key versions
and a result hash.

**FR-SCORE-010 \[Must · L2\]** Manual-review and attendance outcomes
shall be recorded with reviewer, decision and reason. Board decisions
place unresolvable sheets in `MISSING_SHEET` or `UNRESOLVABLE` (D-06).

## 6.11 Merit, Selection and Publication

**FR-RES-001 \[Must · L1\]** Rank by the rounded normalised mark
descending, then fewer wrong answers, then earlier date of birth, then
lower application ID.

**FR-RES-002 \[Must · L2\]** Selection follows D-14 and records each
selected candidate’s post.

**FR-RES-003 \[Must · L2\]** Before publication, a verification run
shall check: every expected sheet has a terminal state; every shift is
scored against its FINAL key; normalisation is frozen for all shifts; a
merit rebuild from history matches the snapshot hash. Publication is
refused if any check fails.

**FR-RES-004 \[Must · L2\]** The full result read model is built in
advance under a hidden revision. At the configured publication instant
(per exam, with timezone), one atomic switch makes the revision live for
everyone. Before that instant the lookup API returns “not yet published”
for every candidate, with no timing differences.

**FR-RES-005 \[Must · L2\]** Result lookups shall be served from the
read model (Redis with a PostgreSQL fallback copy) and keep working with
the scoring, normalisation and result services stopped.

**FR-RES-006 \[Must · L3\]** A published revision is immutable. A
correction creates revision n+1 with a reason, its source versions and
the list of changed candidates.

**FR-RES-007 \[Must · L3\]** A candidate shall see their current result,
all earlier revisions, and for each change: which key version, question
or normalisation change caused it, with per-question detail.

**FR-RES-008 \[Must · L3\]** Every department whose selections change in
a revision shall receive a signed notification of that revision
(FR-DEP).

**FR-RES-009 \[Must · L3\]** The merit list shall be rebuildable from
the event history and versioned inputs alone.

**FR-RES-010 \[Must · L3\]** A rebuild shall be compared with the
published revision by hash and per-row diff. A mismatch raises an alert.

**FR-RES-011 \[Must · L3\]** A selection replaced or withdrawn in a
revision shall show as invalid in the department pull API and the public
verification endpoint.

## 6.12 Candidate Notifications

**FR-NOT-001 \[Must · L1\]** Notifications are created from events:
allocation and card ready, card reissued, objection decision, refund,
result published, result revised.

**FR-NOT-002 \[Must · L2\]** Channel adapters: WhatsApp and SMS, each a
replaceable adapter with a simulator.

**FR-NOT-003 \[Must · L2\]** Each logical notification has an ID =
(candidate, event type, source version). Each (notification, channel)
pair has a unique row and at most one send.

**FR-NOT-004 \[Must · L2\]** The adapter records `SENDING` before
calling the vendor and uses the (notification, channel) ID as the vendor
idempotency key. A worker crash after the call shall not cause a second
send.

**FR-NOT-005 \[Must · L2\]** Channel plan (D-01): first attempt on the
candidate’s assigned primary channel (WhatsApp for the bulk, SMS for the
share SMS can carry within 30 minutes); fallback to the other channel
when no receipt arrives in the window or the vendor rejects the number
(D-02). A candidate with no confirmed delivery on either channel is
listed in the reachability report (FR-NOT-009) and alerted to operators
as a possible invariant 9 breach.

**FR-NOT-006 \[Must · L2\]** Per-vendor token-bucket rate limits (SMS
100/s) shall hold across all worker replicas (shared limiter in Redis).
Work waits in the queue when limited.

**FR-NOT-007 \[Must · L2\]** Delivery receipts may arrive late, twice or
out of order and shall be applied idempotently.

**FR-NOT-008 \[Must · L2\]** Vendor errors retry with bounded back-off
on the same channel only when the vendor confirmed non-acceptance.
Ambiguous outcomes never retry on the same channel.

**FR-NOT-009 \[Must · L2\]** A reachability report after publication
shall list the candidates with no confirmed delivery on any channel.

## 6.13 Department Integration

**FR-DEP-001 \[Must · L2\]** For each result revision, the system shall
build a per-department message: department ID, revision number, previous
revision, selected candidates per post (roll number, name, rank, post),
changes since the previous revision, and reason.

**FR-DEP-002 \[Must · L2\]** Each message shall be signed with
HMAC-SHA256 using a per-department secret. Headers: `X-Delivery-Id`,
`X-Timestamp`, `X-Revision`, `X-Signature` over timestamp + body.

**FR-DEP-003 \[Must · L3\]** Delivery retries with exponential back-off
for up to 72 hours, then alerts. Pending state is persistent.

**FR-DEP-004 \[Must · L2\]** A department verifies a message by
recomputing the signature, rejecting timestamps older than 5 minutes,
and de-duplicating by delivery ID. The verification steps are published
in `docs/events.md`.

**FR-DEP-005 \[Must · L3\]** A pull API lets a department list revisions
after a cursor, so an endpoint that was down for a day catches up
(D-12). Responses are signed the same way.

**FR-DEP-006 \[Must · L3\]** Departments acknowledge receipt.
Unacknowledged revisions stay visible on the admin dashboard.

## 6.14 Helpdesk and Audit

**FR-HELP-001 \[Must · L3\]** Helpdesk staff can look up a candidate’s
application, payment, card and result status by application ID or roll
number, with masked contact details (D-11).

**FR-HELP-002 \[Must · L3\]** Helpdesk sees the same mark-change
explanation as the candidate (FR-RES-007) and the card status with queue
position.

**FR-AUD-001 \[Must · L1\]** Critical actions and state transitions are
written to an append-only audit log.

**FR-AUD-002 \[Must · L1\]** Each audit record holds actor or service,
action, time, trace ID, entity and change summary.

**FR-AUD-003 \[Must · L3\]** Audit, key-version and result-revision
records are hash-chained so tampering is detectable.

**FR-AUD-004 \[Must · L1\]** Result revisions, key versions, allocation
runs and refunds trace to their causes and inputs.

# 7. External Interfaces and Simulators

Each simulator runs as its own container and exposes a control API to
switch faults on and off, so the scenario runner can inject them from a
seed.

| **Simulator**       | **Behaviour**                                                                          | **Fault switches**                                                                                                                 |
|---------------------|----------------------------------------------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------|
| Payment gateway     | Order create, hosted payment, signed callback, status query, refund, refund status     | Timeout, duplicate callback, callback delayed N minutes, callback/query disagreement, second order success, refund timeout         |
| SMS vendor          | Accept, rate limit 100/s, delivery receipts                                            | Silent drop rate (default 2%), 429 on excess rate, slow responses                                                                  |
| WhatsApp vendor     | Accept, delivery receipts                                                              | Receipt delay (default up to 15 min), duplicate receipts, number not on WhatsApp                                                   |
| Scanning hub        | Generates answer-sheet images from seeded responses; uploads batches; sends attendance | Break mid-upload, resume, re-upload whole batch, corrupt image, unreadable sheet, late and out-of-order attendance, poor bandwidth |
| Department endpoint | Receives webhooks, verifies HMAC, records revisions, pulls by cursor                   | Down for N hours, slow, returns 500, rejects bad signatures                                                                        |

# 8. Data Requirements

Each service owns its data. No service reads another’s database. Logical
entities, grouped by owning service:

| **Service**          | **Entities**                                                                                                                                                                                                                                                                                                                                         |
|----------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Identity             | User, Role, Session                                                                                                                                                                                                                                                                                                                                  |
| Application          | Candidate, Application (original submission time, district prefs, post prefs, category claim, accessibility, WhatsApp flag, waiver flag, photo version, signature, photo-ID type, encrypted ID number), ApplicationWindow, CorrectionAudit, DocumentType (per exam, rules), ApplicationDocument (type, version, object key, checksum, review status) |
| Payment              | FeeObligation, PaymentOrder, GatewayEvent (raw), LedgerEntry, Refund                                                                                                                                                                                                                                                                                 |
| Exam setup           | Exam, District, ProximityPolicy (versioned), Centre, Shift, CentreShiftCapacity (general, ground-floor, scribe; versioned), Department, Post (vacancies), Paper, Question                                                                                                                                                                            |
| Allocation           | AllocationRun (base or delta, snapshot hash, algorithm version, parent, result hash), Allocation (active flag, allocation version), SeatCounter, AllocationException                                                                                                                                                                                 |
| Admit card           | AdmitCard (version, status, object key, QR token hash, validity), CardJob                                                                                                                                                                                                                                                                            |
| Scanning             | UploadSession, BatchManifest, AnswerSheet (logical key, checksum, object key, state), SheetResponse, Attendance, ReviewTask                                                                                                                                                                                                                          |
| Evaluation           | AnswerKeyVersion, KeyQuestion (accepted options, dropped), Objection, ObjectionDecision, ScoringRun, Mark (per sheet per key version), NormalisationVersion                                                                                                                                                                                          |
| Result               | ResultRevision (number, reason, source versions, hash, publish time), MeritEntry, Selection, RevisionChange                                                                                                                                                                                                                                          |
| Notification         | Notification, ChannelDelivery (unique per notification and channel), DeliveryReceipt, DepartmentDelivery, DepartmentAck                                                                                                                                                                                                                              |
| Shared (per service) | Outbox, Inbox (processed message IDs), AuditEvent                                                                                                                                                                                                                                                                                                    |
| Platform             | ClockOverride, FaultSwitch (simulators only)                                                                                                                                                                                                                                                                                                         |

## 8.1 Constraints That Enforce Invariants

| **Invariant** | **Database constraint**                                                                                         |
|---------------|-----------------------------------------------------------------------------------------------------------------|
| 1             | Unique `SUCCESS` ledger charge per fee obligation; unique refund per source ID; unique gateway event ID         |
| 2             | `CHECK (allocated <= capacity)` on each centre-shift counter, updated in the same transaction as the allocation |
| 3             | Partial unique index on active allocation per (candidate, exam)                                                 |
| 4             | Unique logical sheet key; unique (sheet, key version) on marks                                                  |
| 5             | Not-null foreign keys from Mark to sheet, image checksum, key version; from MeritEntry to NormalisationVersion  |
| 7             | Result revisions insert-only; unique (exam, revision number)                                                    |
| 9             | Unique (notification ID, channel) on ChannelDelivery                                                            |

## 8.2 File Storage

- Admit-card PDFs, sheet images and candidate documents live in
  S3-compatible object storage, never in the database.
- Buckets are private. Access is through presigned URLs valid for at
  most 5 minutes, issued only to authorized users.
- Every stored object has a SHA-256 checksum in its metadata row.

## 8.3 History and Retention

- Every service keeps its outbox events in an append-only event table
  that is never pruned during the exam cycle. Read models and the merit
  list are rebuilt from it (Scenario 18).
- Retention policy \[PB\]: correction audit records 10 years;
  application and examination data 5 years, subject to legal
  requirements.

# 9. Event, Queue and API Requirements

## 9.1 Event Catalogue

Every event carries the envelope: event ID, type, schema version,
occurred-at (platform clock), producer, trace ID, causation ID,
aggregate ID and aggregate version.

| **Event**                                       | **Producer** | **Consumers**                                  |
|-------------------------------------------------|--------------|------------------------------------------------|
| ApplicationSubmitted, ApplicationCorrected      | Application  | Payment, Allocation                            |
| CandidatePhotoChanged                           | Application  | Admit card                                     |
| FeePaid, FeeWaived                              | Payment      | Application, Allocation                        |
| PaymentReconciled, DuplicateChargeRefunded      | Payment      | Audit, Finance dashboard                       |
| AllocationRunCompleted, AllocationChanged       | Allocation   | Admit card, Notification                       |
| CentreCancelled                                 | Exam setup   | Allocation                                     |
| AdmitCardReady, AdmitCardInvalidated            | Admit card   | Notification, QR read model                    |
| SheetAccepted, SheetQuarantined, SheetFlagged   | Scanning     | Evaluation, Alerts                             |
| AttendanceRecorded                              | Scanning     | Evaluation                                     |
| ManualReviewRequired, ManualReviewResolved      | Evaluation   | Review queue, Evaluation                       |
| AnswerKeyVersionPublished                       | Evaluation   | Scoring workers                                |
| ObjectionFiled, ObjectionDecided                | Evaluation   | Payment (refunds), Notification                |
| RefundRequested, RefundConfirmed                | Payment      | Evaluation, Notification                       |
| SheetScored, ScoringRunCompleted                | Evaluation   | Evaluation (normalisation)                     |
| NormalisationComputed                           | Evaluation   | Result                                         |
| ResultRevisionPrepared, ResultRevisionPublished | Result       | Read models, Notification, Department delivery |
| SelectionChanged                                | Result       | Department delivery                            |
| NotificationDeliveryUpdated                     | Notification | Reachability report                            |

## 9.2 Queues

| **Queue**                           | **Priority**   | **Notes**                         |
|-------------------------------------|----------------|-----------------------------------|
| allocation.runs                     | Normal         | One run at a time per exam (lock) |
| cards.priority, cards.bulk          | Priority first | Workers poll priority before bulk |
| scan.ingest                         | Normal         | Per-sheet jobs; poison to DLQ     |
| scoring.chunks                      | Normal         | Chunks of 1,000 sheets            |
| notify.whatsapp, notify.sms         | Rate-limited   | Shared token buckets              |
| department.delivery                 | Normal         | Long back-off, 72 hours           |
| payment.reconcile, refund.reconcile | Delayed jobs   | Scheduled by platform clock       |

Every queue has bounded retries with exponential back-off and jitter,
and a dead-letter queue with an alert and a replay tool.

## 9.3 Messaging Reliability

**NFR-MSG-001 \[Must · L0\]** State changes and their events are written
in one transaction to an outbox; a relay publishes them. A crash between
the two cannot make them disagree.

**NFR-MSG-002 \[Must · L0\]** Consumers record processed event IDs in an
inbox table in the same transaction as their effect.

**NFR-MSG-003 \[Must · L0\]** Consumers apply events by aggregate
version; an older version than already applied is ignored, a gap waits
or triggers a re-fetch.

**NFR-MSG-004 \[Must · L0\]** Messages that keep failing move to a
dead-letter queue with the error and attempt count.

**NFR-MSG-005 \[Must · L0\]** Workers shut down gracefully, finishing or
releasing in-flight jobs.

**NFR-MSG-006 \[Must · L2\]** Back-pressure: queues absorb load when a
downstream service or vendor slows; producers are never blocked into
data loss; queue depth is alerted.

**NFR-MSG-007 \[Must · L2\]** Urgent work (card reissue after a photo
update or reallocation) uses priority queues and is never behind bulk
work.

**NFR-MSG-008 \[Must · L1\]** Long-running workflows (revised key →
re-scoring → normalisation → revision → publication and notifications)
are coordinated by events with a saga record per run. Each step is
idempotent. A failed step retries; after retries it halts the saga in
`NEEDS_ATTENTION` without publishing anything partial.

## 9.4 Event Versioning (Scenario 17)

**NFR-VER-001 \[Must · L3\]** Within a major version, changes are
additive only. Consumers ignore unknown fields.

**NFR-VER-002 \[Must · L3\]** A breaking change gets a new major
version. During migration the producer publishes both versions;
consumers use upcasters to read old versions. The catalogue in
`docs/events.md` lists versions, producers, consumers and retry rules.

**NFR-VER-003 \[Must · L3\]** The scenario runner shall run old and new
consumer versions side by side and check no message is lost or misread.

## 9.5 Public and Department API

The OpenAPI document (`docs/openapi.yaml`) shall cover at least:

| **Area**     | **Endpoints**                                                                                                                           |
|--------------|-----------------------------------------------------------------------------------------------------------------------------------------|
| Candidate    | Register, login, application CRUD (window-checked), photo update until the photo cutoff, document upload URL, document list and replace |
| Payment      | Create order, gateway callback, order status; objection order                                                                           |
| Admit card   | Card status and queue position, download link, public QR verify                                                                         |
| Scanning hub | Create upload session with manifest, upload sheet or part, session status, commit; attendance ingest                                    |
| Objections   | File, pay, list; expert decide                                                                                                          |
| Results      | Public lookup (roll number + date of birth), candidate result history and explanation, public selection verify                          |
| Department   | Pull revisions by cursor, acknowledge; webhook format                                                                                   |
| Admin        | Allocation run, approve, cancel centre, publish key, schedule publication, document review, resolve review                              |
| Test control | Set and advance clock, set simulator faults, trigger runs (disabled in production mode)                                                 |

Cross-cutting: an `Idempotency-Key` header on every POST that changes
money or state; a `traceparent` header on every request; one error
format; cursor pagination; rate limiting and CAPTCHA on public lookup
endpoints.

# 10. Non-Functional Requirements

## 10.1 Performance and Scalability

**NFR-PERF-001 \[Must · L2\]** The architecture shall support the
brief’s full scale. Each worker type scales horizontally and
independently.

**NFR-PERF-002 \[Must · L2\]** Targets, to be measured by the load test
and reported (scaled-down figures with the extrapolation shown):

| **Path**              | **Brief’s load**                                                  | **Target**                                                                       |
|-----------------------|-------------------------------------------------------------------|----------------------------------------------------------------------------------|
| Result lookup         | 20 lakh in first hour (≈556/s average, 5–10× at the first minute) | 3,000 req/s, p95 \< 200 ms, error rate \< 0.1%                                   |
| Admit-card status     | 9 lakh downloads in 48 h                                          | 500 req/s, p95 \< 200 ms during bulk generation                                  |
| Admit-card generation | 9 lakh cards                                                      | Complete in \< 6 h with the documented worker count                              |
| Notifications         | 9 lakh within 30 min                                              | First attempt to every candidate within 30 min (WhatsApp ≥ 400/s plus SMS 100/s) |
| Scan ingestion        | 2 lakh images a night                                             | Night’s backlog drained by 06:00                                                 |
| Allocation            | 9 lakh applicants                                                 | Base run \< 10 min                                                               |
| Re-scoring            | 3 lakh sheets                                                     | \< 15 min                                                                        |

**NFR-PERF-003 \[Must · L2\]** The lookup path depends only on its read
model and cache, never synchronously on scoring.

**NFR-PERF-004 \[Must · L2\]** The load test reports throughput, latency
percentiles and the point where the system starts to struggle.

## 10.2 Reliability and Consistency

**NFR-REL-001 \[Must\]** The ten invariants (Appendix A) hold under
concurrency, retries, restarts, duplicates and reordering.

**NFR-REL-002 \[Must · L2\]** Read models for card status, results and
QR checks are rebuildable from history and keep serving when their
source services are down.

**NFR-REL-003 \[Must · L1\]** Allocation, normalisation and merit are
deterministic for identical versioned inputs.

## 10.3 Security and Privacy

**NFR-SEC-001 \[Must · L0\]** Least privilege for users, services and
simulators; service credentials per service.

**NFR-SEC-002 \[Must · L0\]** No user can read another candidate’s
personal details, photo, card or sheet (enforced and tested per
endpoint).

**NFR-SEC-003 \[Must · L0\]** No secrets or real personal data in the
repository; secrets come from environment files not committed.

**NFR-SEC-004 \[Must · L2\]** TLS on the public deployment; contact
fields encrypted at rest; personal data masked in logs.

**NFR-SEC-005 \[Must · L1\]** Uploads are checked for type, size, image
decodability and checksum before processing.

**NFR-SEC-006 \[Must · L2\]** Public QR and selection checks expose only
the fields in FR-CARD-010; tokens are unguessable; endpoints are rate
limited.

**NFR-SEC-007 \[Must · L2\]** Result lookup is rate limited per IP and
per roll number to stop enumeration.

## 10.4 Observability and Operability

**NFR-OPS-001 \[Must · L3\]** Every request, job and event carries one
trace ID (W3C trace context) across services, queues and workers, and
logs are searchable by it.

**NFR-OPS-002 \[Must · L0\]** Health and readiness endpoints for every
service and worker.

**NFR-OPS-003 \[Must · L2\]** Metrics: queue depth, processing rate,
retries, DLQ count, worker failures, vendor delivery outcomes, payment
reconciliation gaps.

**NFR-OPS-004 \[Must · L2\]** Alerts: duplicate charge detected,
capacity check violation attempted, DLQ growth, missing sheets,
normalisation SD = 0, notification backlog older than 10 min, department
delivery pending over 1 hour.

**NFR-OPS-005 \[Must · L0\]** Any single worker or service can be
scaled, stopped, killed or restarted without stopping the rest.

## 10.5 Maintainability and Portability

**NFR-MAINT-001 \[Must · L0\]** Stack: React with Vite; Node.js with
Express and TypeScript; PostgreSQL with Prisma or Drizzle and
migrations; Redis; S3-compatible local object store; broker chosen and
defended in the solution document.

**NFR-MAINT-002 \[Must · L0\]** One command starts every service,
worker, data store, broker, object store, simulator and demo data from a
fresh clone with only a container runtime.

**NFR-MAINT-003 \[Must · L0\]** Any worker can run with several
replicas.

**NFR-MAINT-004 \[Must · L0\]** Schema changes through versioned
migrations.

**NFR-MAINT-005 \[Must · L1\]** Service boundaries, events, queues,
retry rules and APIs are documented.

## 10.6 Availability and Recovery

**NFR-AVL-001 \[Must · L2\]** Result lookup availability ≥ 99.9% during
the first 24 hours after publication on the deployed environment.

**NFR-AVL-002 \[Must · L2\]** Recovery point objective 0 for payment and
marks data (synchronous commit; outbox); recovery time objective 30
minutes for the deployment, documented in the operations document.

# 11. Architecture Constraints

- Services own their data and communicate through events on a broker. No
  service reads another’s database.
- Bulk and slow work runs in independently scalable workers fed by
  queues with retries, back-off and dead-letter queues.
- Files live in object storage.
- Read models for card status, result lookup and QR checks are
  rebuildable from history and stay up when their sources are down.
- Answer keys, normalisation and proximity policies are versioned data,
  not code.
- Time comes from the platform clock (FR-TIME-001).
- Every request, job and event is traceable from one ID.
- Broker choice, service boundaries and their reasons are recorded as
  decision records in the solution document.

# 12. Scenarios and Acceptance Criteria

Each scenario has an automated test and is runnable on demand through
the scenario runner against the live system. After every run, the runner
checks all ten invariants.

| **\#** | **Scenario**                                          | **Measurable acceptance criteria**                                                                                                                                                            | **Level** |
|--------|-------------------------------------------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|-----------|
| 1      | Timeout, then two success callbacks, one an hour late | One ledger charge; obligation PAID once; one FeePaid event; late callback logged, no state change                                                                                             | L1        |
| 2      | Allocation for 9 lakh                                 | No counter above capacity; every accessibility candidate on a ground-floor seat (with scribe where needed) or in the exception queue with a reason; second run’s result hash equals the first | L1        |
| 3      | Centre with 900 cancels three days before             | Exactly those 900 moved; no other allocation changed (diff = 900 rows); 900 old cards invalid in QR; 900 new cards READY; exactly one notification each                                       | L2        |
| 4      | Card worker killed halfway                            | READY count = allocated count; one object per card version; no duplicate jobs completed                                                                                                       | L1        |
| 5      | Photo updated after card generated                    | Only that candidate’s card regenerated; its job finishes before the remaining bulk jobs; old card invalid in QR within 60 s                                                                   | L2        |
| 6      | Downloads during generation                           | Status endpoint p95 \< 200 ms under load; each candidate sees status and queue position; no 5xx                                                                                               | L3        |
| 7      | Upload breaks and resumes; batch uploaded twice       | Sheet count = manifest count; no duplicate sheets or scoring jobs                                                                                                                             | L1        |
| 8      | 3,000 unreadable sheets                               | Review queue holds 3,000 tasks; all other sheets scored; their shift’s normalisation waits; other shifts proceed; publication blocked until resolved                                          | L3        |
| 9      | 12,000 paid objections                                | Every upheld objection has exactly one CONFIRMED refund within 1 hour; rejected ones none                                                                                                     | L2        |
| 10     | Revised key: 3 answers changed, 1 dropped             | Every sheet of the shift re-scored once against the new version; normalisation recomputed; each candidate’s explanation lists the 4 questions and the mark change                             | L1        |
| 11     | Scoring worker crashes during 3 lakh re-score         | Run completes; one mark per (sheet, key version); no chunk missing                                                                                                                            | L2        |
| 12     | Results go live at the minute; scoring stopped        | 0 results visible before the instant; all visible within 1 s after; lookups succeed with scoring services stopped                                                                             | L2        |
| 13     | 9 lakh SMS, 100/s, 2% silent drops                    | Rate never above 100/s; every candidate without a receipt gets a fallback on another channel; 0 same-channel duplicates                                                                       | L2        |
| 14     | Wrong normalisation found after publication           | Revision n+1 with reason; ranks changed; every affected department receives a signed message, including one down for a day (via retries or pull)                                              | L3        |
| 15     | Late, out-of-order attendance                         | Final attendance state correct; sheet for an absent candidate flagged, not scored (or mark withdrawn)                                                                                         | L3        |
| 16     | Corrupt sheet image                                   | Quarantined; later sheets processed; alert raised naming hub and batch                                                                                                                        | L2        |
| 17     | Event changes shape                                   | Old and new consumers run together; 0 lost or misread messages                                                                                                                                | L3        |
| 18     | Merit list deleted                                    | Rebuilt from history; hash equals the published revision’s hash                                                                                                                               | L3        |

# 13. Testing Requirements

**TEST-001 \[Must · L1\]** Every scenario and every invariant has
automated tests, including failure cases.

**TEST-002 \[Must · L1\]** One command runs any scenario end to end
against the running system, injects its faults through simulator
switches, and checks all invariants.

**TEST-003 \[Must · L1\]** Scenario runs are repeatable from a seed
(data, fault timing and ordering).

**TEST-004 \[Must · L2\]** Invariants 2, 3 and 4 are tested with
generated random action sequences (property-based), with shrinking to a
minimal failing case.

**TEST-005 \[Must · L2\]** A scaled-down load test of result lookups
reports throughput, latency and the saturation point.

**TEST-006 \[Must · L1\]** Tests cover duplicate, delayed, out-of-order
and version-skewed events.

**TEST-007 \[Must · PB\]** Tests cover deadline boundaries, using the
platform clock, including requests that commit after a deadline.

**TEST-008 \[Must · L1\]** Tests cover cross-candidate access on every
candidate endpoint, including documents (invariant 10).

**TEST-009 \[Must · PB\]** Tests cover document rules: missing required
document blocks submission, invalid file rejected, duplicate upload
idempotent, replacement after the deadline rejected.

# 14. Deliverables

- Public GitHub repository with all services, workers, simulators,
  tests, scenario runner and load test, with a meaningful commit
  history.
- README: one-command setup, test, scenario-runner and load-test
  commands, worker scaling, demo logins, live URL, video link, document
  index.
- `docs/solution.md`: derived requirements (this SRS), conflicts and
  decisions (Section 4), architecture diagram, service and worker
  boundaries, decision records, scenario pass/fail table, known bugs and
  limits, AI use and how it was checked.
- `docs/openapi.yaml` and `docs/events.md`: every public and department
  endpoint; every event and queue with shapes, versions, producers,
  consumers, retry rules and department verification.
- `docs/operations.md`: deployed setup; admit-card release and
  result-day plans; what scales and what breaks first; queue draining;
  how marks and money stay correct; monitoring and alerts; rough monthly
  cost.
- Public deployment with demo data and one login per role.
- Walkthrough video of 3 minutes or less: architecture, one candidate
  from application to result through events and queues, then Scenario 4
  or 11 live with a worker killed and invariants holding.

# 15. Build Order

The brief expects partial completion. Work proceeds in this order; each
step ends with its scenarios passing in the runner.

1.  L0 platform: compose file, broker, outbox and inbox library,
    platform clock, trace propagation, simulators skeleton, scenario
    runner skeleton.
2.  Scenario 1: payment state machine and reconciliation.
3.  Scenario 2: allocation base run.
4.  Scenario 4: admit-card workers.
5.  Scenario 7: resumable scan ingestion.
6.  Scenario 10: keys, scoring, normalisation, explanation. **Minimum
    level reached.**
7.  Scenarios 5, 3, 16, 11, 9, 12, 13, random-sequence tests,
    deployment. **Strong level reached.**
8.  Scenarios 15, 14, 18, 17, 6, 8, full tracing.
9.  PB items (correction window, retention) after step 6, in their
    minimal form.

# 16. Traceability

## 16.1 Invariants

| **Invariant**                                     | **Requirements**                                      | **Tests and scenarios**                           |
|---------------------------------------------------|-------------------------------------------------------|---------------------------------------------------|
| 1 Fee once, refund once                           | FR-PAY-002…009, FR-REF-001, FR-OBJ-004, 8.1           | Scenarios 1, 9; TEST-004 random payment sequences |
| 2 No overfilled centre-shift                      | FR-ALLOC-003, FR-ALLOC-008, 8.1                       | Scenarios 2, 3; TEST-004                          |
| 3 One seat; identical re-run                      | FR-ALLOC-002, 004, 005, 006, 008                      | Scenarios 2, 3; TEST-004                          |
| 4 No sheet lost or scored twice                   | FR-SCAN-001…004, 008, FR-SCORE-003, 004               | Scenarios 7, 11, 16; TEST-004                     |
| 5 Mark traces to sheet, key, normalisation        | FR-SCORE-002, 009, 8.1                                | Scenarios 10, 14                                  |
| 6 Complete before publish; nobody early           | FR-SCORE-007, FR-KEY-006, FR-RES-003, 004             | Scenarios 8, 12                                   |
| 7 No silent change                                | FR-RES-006, 007, 008, FR-DEP-001…005                  | Scenario 14                                       |
| 8 Replaced card or selection invalid everywhere   | FR-CARD-006, 007, 010, FR-RES-011                     | Scenarios 3, 5, 14                                |
| 9 One channel at least; no same-channel duplicate | FR-NOT-003…009                                        | Scenarios 3, 13                                   |
| 10 No access to others’ data                      | FR-AUTH-003, FR-CARD-010, 011, 012, NFR-SEC-002, D-11 | TEST-008                                          |

## 16.2 Stakeholder Statements

| **Stakeholder statement**                                                          | **Requirements**                                  |
|------------------------------------------------------------------------------------|---------------------------------------------------|
| Chairman: never wrong, exact minute, visible corrections                           | D-09, FR-RES-003, 004, 006, 007                   |
| Controller: capacity, ground floor, scribe, fair, repeatable, cancellations        | D-03, D-04, FR-ALLOC-001…010                      |
| Finance: timeouts, duplicate callbacks, fee once, ₹100 objection refunded once     | D-10, D-13, FR-PAY, FR-REF-001, FR-OBJ            |
| Scanning agency: broken uploads, duplicate batches, unreadable sheets              | FR-SCAN-001…009                                   |
| Subject experts: provisional and revised keys, multiple answers, dropped questions | FR-KEY-001…006, FR-OBJ-003                        |
| IT cell: result-day traffic, SMS limits and drops, WhatsApp cost and late receipts | D-01, D-02, FR-RES-004, 005, FR-NOT, NFR-PERF-002 |
| Departments: selection lists, changes even while down                              | D-12, D-14, FR-DEP-001…006                        |
| Helpdesk: where is my card, why did my marks change                                | FR-CARD-009, FR-RES-007, FR-HELP-001, 002         |

# 17. Resolved Questions

These questions were resolved by the project owner on 5 December 2026:

| **\#** | **Question**                               | **Resolution**                                                                                  |
|--------|--------------------------------------------|-------------------------------------------------------------------------------------------------|
| 1      | Scenario 5 vs the correction-deadline lock | Photo stays candidate-editable until the photo cutoff; Scenario 5 supported (D-08)              |
| 2      | Is centre capacity per shift?              | Yes, per centre per shift                                                                       |
| 3      | Ground-floor and scribe capacities         | Configurable per centre-shift; seeded at 30 ground-floor seats, of which 10 scribe slots (D-03) |
| 4      | Mapping selected candidates to posts       | Up to 5 ranked post preferences, filled in merit order (D-14)                                   |
| 5      | Notification channels                      | SMS and WhatsApp only (D-01, D-02)                                                              |
| 6      | Wrong answer on a dropped question         | Not counted as wrong (D-17)                                                                     |
| 7      | Standard deviation and rounding            | Population SD, 2 decimal places, half-up (FR-SCORE-008)                                         |
| 8      | Moving shift after a cancellation          | Allowed (D-16)                                                                                  |

# 18. Definition of Done

- Each implemented requirement traces to its ID and to tests.
- Invariants are enforced by service logic and database constraints.
- Failure scenarios are repeatable from a seed and show safe recovery.
- API and event contracts are documented and versioned.
- An operator can follow a candidate or job across services by one trace
  ID.
- Fresh-clone setup and every documented command work in a clean
  environment.
- Known gaps and unimplemented scenarios are stated honestly in the
  scenario table.
- No secrets or real personal data in the public repository.

# Appendix A — The Ten Invariants from the Brief

1.  No applicant is charged the exam fee more than once, and an upheld
    objection is refunded exactly once.
2.  No centre and shift is ever allocated more candidates than it has
    seats.
3.  Each candidate holds exactly one seat. Running the allocation again
    on the same data gives exactly the same result.
4.  No answer sheet is lost, or scored twice, however many times it is
    uploaded.
5.  Every mark traces back to its sheet image, the answer key version
    and the normalisation version that produced it.
6.  A result is published only when every sheet has been scored against
    the final key. Nobody sees any result before the announced minute.
7.  A published result never changes silently. Every correction is a
    new, numbered revision with a reason, visible to the candidate and
    to the departments affected.
8.  An admit card or selection that has been replaced or withdrawn shows
    as invalid everywhere, including in its QR code.
9.  Every candidate is notified of their result through at least one
    channel, and no candidate gets the same notification twice on the
    same channel.
10. No one sees another candidate’s personal details, photo or answer
    sheet.

# Appendix B — Implementation Note

This SRS is a requirements baseline, not a database schema or a mandate
for a specific broker or topology. Those choices, with reasons, belong
in the solution document’s decision records.
