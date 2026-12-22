// SPDX-License-Identifier: Apache-2.0
import { jobSubject, literal, classifyJobPayload } from './async-promote-queue-utils.js';

export interface RecordTerms { states: Set<string>; payloads: Set<string> }

/** Preserve every distinct term. Retention also inspects partially indexed records. */
export function promoteRecordTerms(rows: readonly Record<string, string>[]) {
  const subjects = new Map<string, RecordTerms>();
  for (const row of rows) {
    const id = row['job'], state = row['state'], payload = row['payload'];
    if (id === undefined) continue;
    const record = subjects.get(id) ?? { states: new Set<string>(), payloads: new Set<string>() };
    if (state !== undefined) record.states.add(state);
    if (payload !== undefined) record.payloads.add(payload);
    subjects.set(id, record);
  }
  return subjects;
}

// Validate the stored terms independently of worker policy. Retention must
// still see structurally valid payloads written by a future version.
export function assessPromoteRecord(subject: string, record: RecordTerms) {
  const payloads = [...record.payloads].map(classifyJobPayload);
  const single = payloads.length === 1 && payloads[0]?.kind === 'job' ? payloads[0].job : undefined;
  const term = record.states.size === 1 ? [...record.states][0] : undefined;
  const consistent = !!single && subject === jobSubject(single.jobId) && term !== undefined;
  const workerMatches = consistent && (term === single.state || term === literal(single.state));
  let indexedState: unknown;
  if (term) {
    try { indexedState = JSON.parse(term); } catch { /* non-JSON legacy encoding */ }
  }
  return { single, workerMatches, indexedStateMatches: consistent && indexedState === single.state, payloads };
}
