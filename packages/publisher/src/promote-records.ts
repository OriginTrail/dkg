// SPDX-License-Identifier: Apache-2.0
import { jobSubject, literal, classifyJobPayload } from './async-promote-queue-utils.js';

interface RecordTerms { states: Set<string>; payloads: Set<string> }

/** Preserve every distinct term. Retention also inspects partially indexed records. */
export function promoteRecordTerms(rows: readonly Record<string, string>[], scope: 'worker' | 'retention' | 'replay') {
  const subjects = new Map<string, RecordTerms>();
  for (const row of rows) {
    const id = row['job'], state = row['state'], payload = row['payload'];
    if (id === undefined || (scope === 'worker' && (!id || !state))
      || (scope === 'replay' && state === undefined && payload === undefined)) continue;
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

// Validate the stored terms independently of worker policy. Retention must
// still see structurally valid payloads written by a future version.
export function assessPromoteRecord(subject: string, record: RecordTerms, policy: 'worker' | 'retention') {
  const payloads = [...record.payloads].map(classifyJobPayload);
  const single = payloads.length === 1 && payloads[0]?.kind === 'job' ? payloads[0].job : undefined;
  const term = record.states.size === 1 ? [...record.states][0] : undefined;
  const matches = !!single && subject === jobSubject(single.jobId) && stateMatches(term, single.state, policy);
  return { single, matches, payloads };
}
