export { buildEvaluation, type EvaluationApiDeps } from './app.js';
export {
  CHUNK_SIZE,
  SCORING_QUEUE,
  normaliseExam,
  publishKeys,
  requestNormalisation,
  scoreChunk,
  scoringJobs,
  type EvaluationDatabase,
  type EvaluationDeps,
} from './evaluation.js';
export { explainCandidate, explainSheet } from './explain.js';
export { normalise, resultHash } from './normalise.js';
export { PROJECTED_EVENTS, project } from './projections.js';
export { tables } from './schema.js';
export { QUESTIONS, SCORING_RULE_VERSION, scoreSheet } from './scoring.js';
export { evaluationEnvSchema, scoringWorkerEnvSchema, start, startWorker } from './start.js';
