import { createHash } from 'node:crypto';
import { PACKAGE_SHARD_COUNTS } from '../lib/ci-lanes.mjs';
import { singleLine } from './github-diagnostics.mjs';

// Keep run IDs as strings, even when they exceed Number.MAX_SAFE_INTEGER.
export const validRunId = value => typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value);
export const validSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
export const positiveInteger = value => validRunId(value) && positive(Number(value)) ? Number(value) : null;
export const validRun = ({ runId, commit, attempt }) => validRunId(runId) && validSha(commit) && positive(attempt);

export const fieldText = value => singleLine(value).trim().slice(0, 360);
// Display text can be shortened or normalized. Compare the original JUnit
// titles without putting unbounded parameters in the diagnostic artifact.
export const testTitleId = title => title ? createHash('sha256').update(title).digest('hex') : null;
export const safeFile = file => typeof file === 'string' && file.length <= 280
  && /^[a-zA-Z0-9_][\w./-]*\.[cm]?[jt]sx?$/.test(file) && !file.split('/').includes('..');

// A seed without the matching path cannot reproduce a shrunk counterexample.
export function propertyReplay(seed, path) {
  if (!Number.isInteger(seed) || seed < -2147483648 || seed > 2147483647
    || typeof path !== 'string' || path.length > 160
    || !path.split(':').every(n => /^\d{1,10}$/.test(n) && Number(n) <= 2147483647)) {
    return { seed: null, path: null };
  }
  return { seed, path };
}

// Local diagnostics may omit CI identity. A downloaded report must prove
// which run and attempt it describes. Never import an artifact's command.
export function parseFailureRecord(row) {
  if (!row || !validRun(row) || typeof row.lane !== 'string' || !Object.hasOwn(PACKAGE_SHARD_COUNTS, row.lane)
    || typeof row.failedAt !== 'string' || !Number.isFinite(Date.parse(row.failedAt))
    || typeof row.message !== 'string' || !fieldText(row.message)
    || ![row.file, row.test].every(v => v === null || typeof v === 'string')) {
    throw new Error('invalid diagnostic');
  }
  return {
    runId: row.runId, commit: row.commit, attempt: row.attempt, lane: row.lane, failedAt: row.failedAt,
    file: safeFile(row.file) ? row.file : null, test: fieldText(row.test) || null,
    titleId: typeof row.titleId === 'string' && /^[a-f0-9]{64}$/.test(row.titleId) ? row.titleId : null,
    message: fieldText(row.message), pr: positive(row.pr) ? row.pr : null,
    ...propertyReplay(row.seed, row.path),
  };
}
