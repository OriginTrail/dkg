// SPDX-License-Identifier: Apache-2.0
import { jobSubject, literal, classifyJobPayload, knownPromoteJob, parseIntegerLiteral } from './async-promote-queue-utils.js';
import type { PromoteJob, PromoteRecordInspection } from './async-promote-queue-types.js';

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

// Structural validity does not imply a state that this worker understands.
// Retention uses the structural job. Claim and replay require a known state.
function decodeRecord(subject: string, { state, payload }: RecordValues) {
  const parsed = classifyJobPayload(payload.kind === 'single' ? payload.term : undefined);
  const structural = parsed.kind === 'job' ? parsed.job : undefined;
  const conflict = state.kind === 'conflicting' ? 'conflicting-states' as const
    : payload.kind === 'conflicting' ? 'conflicting-payloads' as const : undefined;
  return { structural, known: knownPromoteJob(parsed), conflict,
    subjectMatches: !!structural && subject === jobSubject(structural.jobId),
    stateTerm: state.kind === 'single' ? state.term : undefined };
}

export function retentionRecord(subject: string, record: Terms) {
  const { structural: job, conflict, subjectMatches, stateTerm } = decodeRecord(subject, recordValues(record));
  let indexed = false;
  if (job && !conflict && subjectMatches && stateTerm !== undefined) {
    try { indexed = JSON.parse(stateTerm) === job.state; } catch { /* malformed index */ }
  }
  return { job, indexed };
}

function matchesWorkerState(term: string, state: string) {
  return term === state || term === literal(state);
}

export function workerRecord(subject: string, values: RecordValues) {
  const { known: job, conflict, subjectMatches, stateTerm } = decodeRecord(subject, values);
  const reason = conflict ?? (!job ? 'unreadable-payload'
    : !subjectMatches ? 'subject-mismatch'
    : stateTerm === undefined || !matchesWorkerState(stateTerm, job.state) ? 'state-mismatch' : undefined);
  if (job && !reason) return { job };
  const inspection: PromoteRecordInspection = { subject, reason: reason ?? 'unreadable-payload' };
  return { inspection };
}

/** Even an inconsistent subject can own work. Preserve every readable
 * payload's lane if either the state index or a payload reports a holder. */
export function claimRecord(subject: string, record: Terms) {
  const decision = workerRecord(subject, recordValues(record));
  const readable = decision.job ? [decision.job] : [...record.payloads]
    .map(term => knownPromoteJob(classifyJobPayload(term))).filter(job => job !== null);
  const held = record.states.has('running') || record.states.has(literal('running'))
    || readable.some(job => job.state === 'running');
  const holders = held ? readable : [];
  return { ...decision, holders, damaged: decision.inspection && holders.length ? { subject, holders } : undefined };
}

/** A damaged running record: the jobs its payloads describe. */
export interface DamagedRecord { subject: string; holders: readonly PromoteJob[] }

/** It keeps its lane as long as any lease in it runs, and ends with the last one. */
export function damagedLeaseExpiry({ holders }: DamagedRecord): number {
  return Math.max(...holders.map(job => job.lease?.expiresAt ?? 0));
}

/**
 * The job to end it as, under the subject's own id so that a healthy record of another id stays
 * untouched. Of several payloads the one which got furthest counts: it must not be taken for a share
 * that never started.
 */
export function damagedRecordJob({ subject, holders }: DamagedRecord): { job: PromoteJob; renamed: boolean } | undefined {
  const [job] = [...holders].sort((a, b) =>
    Number(b.commitMarker?.promoteStarted === true) - Number(a.commitMarker?.promoteStarted === true) || b.updatedAt - a.updatedAt);
  const prefix = jobSubject('');
  if (!job || !subject.startsWith(prefix)) return undefined;
  const jobId = subject.slice(prefix.length);
  return { job: { ...job, jobId }, renamed: jobId !== job.jobId };
}
