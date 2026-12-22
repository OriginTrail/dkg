// SPDX-License-Identifier: Apache-2.0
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
