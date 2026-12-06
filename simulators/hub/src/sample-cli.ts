import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseSampleArgs, sampleFiles } from './sample.js';

/**
 * Writes a small folder of sample answer sheets for the hub screen, and the shift's answer key:
 *
 *   pnpm sample-sheets -- --count 20 --shift S1 --rolls R00000003 --corrupt 5 --out sample-sheets
 *
 * At most 30 sheets. --rolls puts real candidates' roll numbers first (their marks then show on their Marks page);
 * --corrupt cuts those sheets (1-based) short, so the ingest quarantines them and an alert opens.
 */
try {
  const options = parseSampleArgs(process.argv.slice(2));
  const out = resolve(options.out);
  await mkdir(out, { recursive: true });
  const files = sampleFiles(options);
  for (const f of files) await writeFile(join(out, f.name), f.bytes);
  process.stdout.write(
    `Wrote ${files.length - 1} sheets for ${options.examId} shift ${options.shiftId} and its answer key to ${out}\n`,
  );
} catch (err) {
  process.stderr.write(`${(err as Error).message}\n`);
  process.exitCode = 1;
}
