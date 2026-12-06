/**
 * The demo exam's districts (services/catalog/src/demo.ts seeds 30, D01 to D30). The candidate API has no list of
 * them yet, so the form offers these.
 */
export const DISTRICTS = Array.from({ length: 30 }, (_v, i) => {
  const n = String(i + 1).padStart(2, '0');
  return { code: `D${n}`, name: `District ${i + 1}` };
});

/** The demo exam (services/catalog EXAM_ID). The catalog API has no list of exams yet. */
export const EXAM_ID = 'EXAM-2026';

/** Post codes as the demo application uses them (the catalog has no posts yet). */
export const POSTS = ['P01', 'P02', 'P03', 'P04', 'P05'].map((code) => ({
  code,
  name: `Post ${code}`,
}));

/** Documents the demo exam asks for, and when (services/application/src/seed.ts). */
export const DOCUMENTS = [
  { code: 'MARKS_10TH', label: 'Class 10 marks sheet', when: 'ALWAYS' },
  { code: 'PHOTO_ID', label: 'Photo ID', when: 'ALWAYS' },
  { code: 'CASTE', label: 'Category certificate', when: 'CATEGORY_CLAIM' },
  { code: 'DISABILITY', label: 'Disability certificate', when: 'ACCESSIBILITY' },
] as const;

/** The documents a declaration needs (as the application service checks at submission). */
export function documentsNeeded(category: string, accessibility: boolean) {
  return DOCUMENTS.filter(
    (d) =>
      d.when === 'ALWAYS' ||
      (d.when === 'CATEGORY_CLAIM' && category !== 'GEN') ||
      (d.when === 'ACCESSIBILITY' && accessibility),
  );
}
