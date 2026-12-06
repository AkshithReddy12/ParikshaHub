/** Response shapes of the candidate API (docs/openapi.yaml). */

export interface MyApplication {
  applicationId: string;
  rollNo: string;
  status: 'DRAFT' | 'SUBMITTED' | 'WITHDRAWN';
  version: number;
  submittedAt: string | null;
  fullName: string;
  dob: string;
  mobileMasked: string;
  photoIdType: string;
  photoIdLast4: string;
  category: string;
  districtPrefs: string[];
  postPrefs: string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  photoVersion: number;
  deadlines: {
    closesAt: string | null;
    correctionClosesAt: string | null;
    photoCutoffAt: string | null;
  };
  feeStatus: 'DUE' | 'PAID' | 'WAIVED';
}

export interface MyDocument {
  docType: string;
  version: number;
  contentType: string;
  bytes: number;
  reviewStatus: string;
  reviewReason: string | null;
}

export interface Fee {
  obligationId: string;
  kind: 'EXAM_FEE' | 'OBJECTION_FEE';
  amountPaise: number;
  status: 'DUE' | 'PAID' | 'WAIVED' | 'CANCELLED';
  openOrderId: string | null;
}

export interface Order {
  orderId: string;
  obligationId: string;
  amountPaise: number;
  status: 'CREATED' | 'PENDING' | 'SUCCESS' | 'FAILED';
  redirectUrl: string;
  expiresAt: string;
}

export type CardStatus =
  | 'NOT_ALLOCATED'
  | 'PENDING'
  | 'QUEUED'
  | 'GENERATING'
  | 'READY'
  | 'FAILED'
  | 'SUPERSEDED'
  | 'WITHDRAWN';

export interface MyCard {
  status: CardStatus;
  version?: number;
  priority?: 'PRIORITY' | 'BULK';
  centre?: string;
  shift?: string;
  qrToken?: string;
  updatedAt?: string;
}

export interface PhotoChange {
  photoVersion: number;
  changed: boolean;
  cardReissue: 'QUEUED_PRIORITY' | 'NONE';
  photoCutoffAt: string | null;
}

export interface Marks {
  exams: {
    examId: string;
    shiftId?: string;
    rollNo: string;
    sheetState: string | null;
    marks: {
      keyVersion: number;
      keyStatus: string;
      raw: string;
      correct: number;
      wrong: number;
      blank: number;
      droppedAwarded: number;
      scoredAt: string;
    }[];
    revisions?: {
      fromKey: number;
      toKey: number;
      reason: string | null;
      questions: {
        q: number;
        marked: string;
        key: { from: string; to: string };
        outcome: { from: string; to: string };
        change: string;
      }[];
      raw: { from: string; to: string; change: string };
    }[];
    normalised?: {
      normalisationVersion: number;
      keyVersion?: number;
      raw: string;
      normalised: string;
      change?: string;
      computedAt: string;
    }[];
  }[];
}

/** Exam setup (catalog) shapes, for the board administrator's screens. */
export interface District {
  code: string;
  name: string;
}

export interface ProximityPolicy {
  version: number;
  policy: Record<string, string[]>;
}

export interface Shift {
  id: string;
  examId: string;
  startsAt: string;
  reportingAt: string;
  gateClosesAt: string;
  paperId: string;
}

export interface CentreShift {
  shiftId: string;
  generalSeats: number;
  groundFloorSeats: number;
  scribeSlots: number;
  status: 'ACTIVE' | 'CANCELLED';
  version: number;
}

export interface Centre {
  code: string;
  districtCode: string;
  name: string;
  address: string;
  version: number;
  shifts: CentreShift[];
}

export interface CancelResult {
  centreCode: string;
  cancelled: string[];
  alreadyCancelled: string[];
}

/** Allocation, admit-card release and notification shapes, for the controller's screens. */
export type RunStatus = 'QUEUED' | 'RUNNING' | 'COMPUTED' | 'FINALISED' | 'FAILED';

export interface RunSummary {
  candidates: number;
  accessibilityCandidates: number;
  allocated: number;
  byRank: { pref1: number; pref2: number; pref3: number; nearby: number };
  bySeatKind: Record<'GENERAL' | 'GROUND_FLOOR' | 'SCRIBE', number>;
  exceptions: Record<'NO_ACCESSIBLE_SEAT' | 'NO_SEAT_IN_RANGE', number>;
  seats: { general: number; groundFloor: number; scribe: number };
  releasedGroundFloor: number;
  byDistance?: Record<string, number>;
  reclaimedGroundFloor?: number;
  byStep?: {
    sameShiftSameDistrict: number;
    otherShiftSameDistrict: number;
    otherPreference: number;
    nearby: number;
  };
}

export interface AllocationRun {
  runId: string;
  examId: string;
  runNo: number;
  type: 'BASE' | 'DELTA';
  status: RunStatus;
  parentRunId: string | null;
  verifyOf: string | null;
  snapshotHash: string | null;
  algorithmVersion: string;
  resultHash: string | null;
  total: number | null;
  written: number;
  allocated: number | null;
  exceptions: number | null;
  summary: RunSummary | null;
  published: boolean;
  error: string | null;
  createdAt: string;
  computedAt: string | null;
  finalisedAt: string | null;
}

export interface SeatRef {
  centreShiftId: string;
  seatKind: 'GENERAL' | 'GROUND_FLOOR' | 'SCRIBE';
}

export interface RunChanges {
  runId: string;
  items: {
    candidateId: string;
    allocationVersion: number;
    from: (SeatRef & { allocationVersion: number }) | null;
    to: SeatRef | null;
  }[];
  nextCursor: string | null;
}

export interface AllocationExceptions {
  runId: string | null;
  items: {
    candidateId: string;
    runId: string;
    reason: 'NO_ACCESSIBLE_SEAT' | 'NO_SEAT_IN_RANGE';
    applicationId: string | null;
    districtPrefs: string[] | null;
    needsGroundFloor: boolean | null;
    needsScribe: boolean | null;
  }[];
  nextCursor: string | null;
}

export interface SeatUse {
  centreShiftId: string;
  districtCode: string;
  status: string;
  capacity: { general: number; groundFloor: number; scribe: number };
  used: {
    general: number;
    groundFloor: number;
    scribe: number;
    releasedGroundFloorToGeneral: number;
  };
}

export interface CardProgress {
  examId: string;
  releasedAt: string | null;
  seated: number;
  failed: number;
  cards: Partial<Record<CardStatus, number>>;
}

export interface NotificationItem {
  id: string;
  type: string;
  sourceVersion: number;
  channel: string;
  data: Record<string, unknown>;
  createdAt: string;
}
