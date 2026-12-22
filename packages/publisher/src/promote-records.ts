// SPDX-License-Identifier: Apache-2.0
import { jobSubject, literal, classifyJobPayload, parseIntegerLiteral } from './async-promote-queue-utils.js';

interface Terms { states: Set<string>; payloads: Set<string> }
export interface RecordTerms extends Terms { stateCount: number; payloadCount: number }

/** A replay sample represents exactly one stored term only at cardinality one. */
export function replayRecordTerms(row: Record<string, string>): RecordTerms {
  const stateCount = parseIntegerLiteral(row.states!);
  const payloadCount = parseIntegerLiteral(row.payloads!);
  return {
    stateCount, payloadCount,
    states: new Set(stateCount === 1 && row.state !== undefined ? [row.state] : []),
    payloads: new Set(payloadCount === 1 && row.payload !== undefined ? [row.payload] : []),
  };
}

/** Preserve every distinct term. Retention also inspects partially indexed records. */
export function promoteRecordTerms(rows: readonly Record<string, string>[]) {
  const subjects = new Map<string, RecordTerms>();
  for (const row of rows) {
    const id = row['job'], state = row['state'], payload = row['payload'];
    if (id === undefined) continue;
    const record = subjects.get(id) ?? { states: new Set<string>(), payloads: new Set<string>(), stateCount: 0, payloadCount: 0 };
    if (state !== undefined) record.states.add(state);
    if (payload !== undefined) record.payloads.add(payload);
    record.stateCount = record.states.size;
    record.payloadCount = record.payloads.size;
    subjects.set(id, record);
  }
  return subjects;
}

// Validate the stored terms independently of worker policy. Retention must
// still see structurally valid payloads written by a future version.
export function assessPromoteRecord(subject: string, record: RecordTerms) {
  const payloads = [...record.payloads].map(classifyJobPayload);
  const single = record.payloadCount === 1 && payloads[0]?.kind === 'job' ? payloads[0].job : undefined;
  const term = record.stateCount === 1 ? [...record.states][0] : undefined;
  const consistent = !!single && subject === jobSubject(single.jobId) && term !== undefined;
  const workerMatches = consistent && (term === single.state || term === literal(single.state));
  let indexedState: unknown;
  if (term) {
    try { indexedState = JSON.parse(term); } catch { /* non-JSON legacy encoding */ }
  }
  const conflict = record.stateCount > 1 ? 'conflicting-states' as const
    : record.payloadCount > 1 ? 'conflicting-payloads' as const : undefined;
  return { conflict, single, workerMatches, indexedStateMatches: consistent && indexedState === single.state, payloads };
}
