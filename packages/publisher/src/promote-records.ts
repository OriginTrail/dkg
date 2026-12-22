// SPDX-License-Identifier: Apache-2.0
import { jobSubject, literal, classifyJobPayload, knownPromoteJob, parseIntegerLiteral } from './async-promote-queue-utils.js';
import type { PromoteRecordInspection } from './async-promote-queue-types.js';

type Value = { kind: 'missing' } | { kind: 'single'; term: string } | { kind: 'conflicting' };
interface RecordValues { state: Value; payload: Value }
interface Terms { states: Set<string>; payloads: Set<string> }

function value(count: number, term: string | undefined): Value {
  if (count > 1) return { kind: 'conflicting' };
  return count === 1 && term !== undefined ? { kind: 'single', term } : { kind: 'missing' };
}

export function replayRecordTerms(row: Record<string, string>): RecordValues {
  return {
    state: value(parseIntegerLiteral(row.states!), row.state),
    payload: value(parseIntegerLiteral(row.payloads!), row.payload),
  };
}

export function recordValues({ states, payloads }: Terms): RecordValues {
  return {
    state: value(states.size, states.values().next().value),
    payload: value(payloads.size, payloads.values().next().value),
  };
}

/** Preserve every distinct term until worker lane reservations have been determined. */
export function promoteRecordTerms(rows: readonly Record<string, string>[]) {
  const subjects = new Map<string, Terms>();
  for (const { job, state, payload } of rows) {
    if (job === undefined) continue;
    const record = subjects.get(job) ?? { states: new Set<string>(), payloads: new Set<string>() };
    if (state !== undefined) record.states.add(state);
    if (payload !== undefined) record.payloads.add(payload);
    subjects.set(job, record);
  }
  return subjects;
}

export function matchesIndexedState(term: string, state: string) {
  try { return JSON.parse(term) === state; } catch { return false; }
}

function matchesWorkerState(term: string, state: string) {
  return term === state || term === literal(state);
}

// Retention needs structural jobs even when later writers use unknown states.
export function assessPromoteRecord(subject: string, { state, payload }: RecordValues,
  matches: (term: string, state: string) => boolean) {
  const parsed = classifyJobPayload(payload.kind === 'single' ? payload.term : undefined);
  const single = parsed.kind === 'job' ? parsed.job : undefined;
  const reason: PromoteRecordInspection['reason'] | undefined =
    state.kind === 'conflicting' ? 'conflicting-states'
    : payload.kind === 'conflicting' ? 'conflicting-payloads'
    : !single ? 'unreadable-payload'
    : subject !== jobSubject(single.jobId) ? 'subject-mismatch'
    : state.kind !== 'single' || !matches(state.term, single.state) ? 'state-mismatch' : undefined;
  return { reason, single, parsed };
}

export function workerRecord(subject: string, values: RecordValues) {
  const { parsed, reason } = assessPromoteRecord(subject, values, matchesWorkerState);
  const job = knownPromoteJob(parsed);
  if (!reason && job) return { job };
  const inspection: PromoteRecordInspection = { subject,
    reason: !job && reason !== 'conflicting-states' && reason !== 'conflicting-payloads'
      ? 'unreadable-payload' : reason ?? 'unreadable-payload' };
  return { inspection };
}
