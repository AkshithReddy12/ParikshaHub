import { parseArgs } from 'node:util';
import { createDatabase, loadServiceDbEnv } from '@ph/platform';
import { generateCandidates, insertCandidates, readDemand } from './load.js';

/**
 * Seeds the allocation projection with load candidates (default 9 lakh) for the running stack's exam. The catalog's
 * centres must already be projected (the catalog seeds and publishes them on start).
 *
 *   docker compose exec allocation node node_modules/@ph/allocation/dist/load-cli.js --candidates 900000
 *
 * Local and demo only: refuses a deployment.
 */
async function main(): Promise<void> {
  if (process.env.DEPLOYED === 'true' || process.env.NODE_ENV === 'production') {
    throw new Error('load data is for local runs only');
  }
  const { values } = parseArgs({
    options: {
      candidates: { type: 'string', default: '900000' },
      exam: { type: 'string', default: process.env.EXAM_ID ?? 'EXAM-2026' },
      seed: { type: 'string', default: '42' },
    },
  });
  const count = Number(values.candidates);
  if (!Number.isInteger(count) || count < 1)
    throw new Error('--candidates must be a positive integer');
  const database = createDatabase({
    ...loadServiceDbEnv('allocation'),
    applicationName: 'allocation-load',
  });
  try {
    const demand = await readDemand(database.pool, values.exam);
    if (demand.districts.length === 0) {
      throw new Error(`no centres projected for ${values.exam} yet; start the catalog first`);
    }
    const started = performance.now();
    const candidates = generateCandidates({
      examId: values.exam,
      candidates: count,
      seed: Number(values.seed),
      ...demand,
    });
    await insertCandidates(database.pool, values.exam, candidates);
    process.stdout.write(
      `${JSON.stringify({
        exam: values.exam,
        candidates: count,
        seconds: Math.round((performance.now() - started) / 100) / 10,
      })}\n`,
    );
  } finally {
    await database.close();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}
`);
  process.exit(1);
});
