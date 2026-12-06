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
