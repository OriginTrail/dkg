// SPDX-License-Identifier: Apache-2.0
import { jobSubject, literal, parseJobPayload } from './async-promote-queue-utils.js';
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

/** Both policies require a single payload owned by this subject and a matching singleton index. */
export function recordMatches(record: RecordTerms, subject: string, job: { jobId: string; state: string },
  matches: (term: string, state: string) => boolean): boolean {
  return record.payloads.size === 1 && subject === jobSubject(job.jobId)
    && record.states.size === 1 && matches([...record.states][0]!, job.state);
}

export function workerRecord(subject: string, record: RecordTerms) {
  const parsed = [...record.payloads].map(parseJobPayload).filter((job): job is PromoteJob => !!job);
  const job = parsed[0];
  const running = record.states.has('running') || record.states.has(literal('running'))
    || parsed.some(item => item.state === 'running');
  const holders = running ? parsed : [];
  if (job && recordMatches(record, subject, job, (term, state) => term === state || term === literal(state))) {
    return { holders, job };
  }
  const reason: PromoteRecordInspection['reason'] = record.states.size > 1 ? 'conflicting-states'
    : record.payloads.size > 1 ? 'conflicting-payloads'
    : !job ? 'unreadable-payload'
    : subject !== jobSubject(job.jobId) ? 'subject-mismatch' : 'state-mismatch';
  return { holders, inspection: running ? { subject, reason } : undefined };
}
