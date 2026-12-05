import { documentType, applicationWindow } from './schema.js';
import type { ApplicationDb } from './app.js';

/**
 * The demo exam's application window and document types (FR-DOC-001), until the catalog service owns them.
 * Only inserts what is missing, so a board's later changes are kept.
 */
export async function seedDemoExam(db: ApplicationDb, examId: string): Promise<void> {
  await db
    .insert(applicationWindow)
    .values({
      examId,
      opensAt: new Date('2026-11-01T00:00:00+05:30'),
      closesAt: new Date('2027-01-15T23:59:59+05:30'),
      correctionClosesAt: new Date('2027-01-25T23:59:59+05:30'),
    })
    .onConflictDoNothing();
  await db
    .insert(documentType)
    .values([
      { examId, code: 'MARKS_10TH', requiredWhen: 'ALWAYS' as const },
      { examId, code: 'PHOTO_ID', requiredWhen: 'ALWAYS' as const },
      { examId, code: 'CASTE', requiredWhen: 'CATEGORY_CLAIM' as const },
      { examId, code: 'DISABILITY', requiredWhen: 'ACCESSIBILITY' as const },
      { examId, code: 'QUALIFICATION', requiredWhen: 'POST_REQUIRES' as const },
    ])
    .onConflictDoNothing();
}
