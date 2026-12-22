// SPDX-License-Identifier: Apache-2.0
import { jobSubject, literal, classifyJobPayload, knownPromoteJob } from './async-promote-queue-utils.js';
import type { PromoteJob, PromoteRecordInspection } from './async-promote-queue-types.js';

interface RecordTerms { states: Set<string>; payloads: Set<string> }

/** Preserve every distinct term. Retention also inspects partially indexed records. */
export function promoteRecordTerms(rows: readonly Record<string, string>[], scope: 'worker' | 'retention') {
  const subjects = new Map<string, RecordTerms>();
  for (const row of rows) {
    const id = row['job'], state = row['state'], payload = row['payload'];
    if (id === undefined || (scope === 'worker' && (!id || !state || !payload))) continue;
    const record = subjects.get(id) ?? { states: new Set<string>(), payloads: new Set<string>() };
    if (state !== undefined) record.states.add(state);
    if (payload !== undefined) record.payloads.add(payload);
    subjects.set(id, record);
  }
  return subjects;
}

function stateMatches(term: string | undefined, state: string, policy: 'worker' | 'retention') {
  if (policy === 'worker') return term === state || term === literal(state);
  if (!term) return false;
  try { return JSON.parse(term) === state; } catch { return false; }
}

// Preserve unrecognized state strings for retention. Only known jobs may
// reserve a worker lane or be replayed. No consumer chooses a sibling payload.
export function assessPromoteRecord(subject: string, record: RecordTerms, policy: 'worker' | 'retention') {
  const payloads = [...record.payloads].map(classifyJobPayload);
  const single = payloads.length === 1 && payloads[0]?.kind === 'job' ? payloads[0].job : undefined;
  const term = record.states.size === 1 ? [...record.states][0] : undefined;
  const matches = !!single && subject === jobSubject(single.jobId) &&
    stateMatches(term, single.state, policy);
  const parsed = payloads.map(knownPromoteJob).filter((job): job is PromoteJob => !!job);
  const job = parsed[0];
  const running = record.states.has('running') || record.states.has(literal('running'))
    || parsed.some(item => item.state === 'running');
  const holders = running ? parsed : [];
  if (job && matches) {
    return { holders, job, single, matches };
  }
  const reason: PromoteRecordInspection['reason'] = record.states.size > 1 ? 'conflicting-states'
    : record.payloads.size > 1 ? 'conflicting-payloads'
    : !job ? 'unreadable-payload'
    : subject !== jobSubject(job.jobId) ? 'subject-mismatch' : 'state-mismatch';
  return { holders, single, matches, inspection: { subject, reason } };
}
