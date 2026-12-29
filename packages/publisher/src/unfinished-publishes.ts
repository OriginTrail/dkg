// SPDX-License-Identifier: Apache-2.0
import { sparqlString } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import {
  CONTROL_FAILURE_CODE, CONTROL_FAILURE_RESOLUTION, CONTROL_HAS_REQUEST, CONTROL_INCLUDED_AT, CONTROL_NEXT_RETRY_AT, CONTROL_SHARE_OPERATION_ID,
  CONTROL_STATUS, CONTROL_TX_HASH, CONTROL_TX_HASH_CHECKED, DEFAULT_CONTROL_GRAPH_URI, literal,
} from './async-lift-control-plane.js';
import { LIFT_JOB_FAILURE_CODES, getLiftJobFailurePolicy } from './lift-job-failures.js';
import { LIFT_JOB_STATES, TERMINAL_LIFT_JOB_STATES } from './lift-job-states.js';
import { stripOptionalLiteral } from './sparql-binding-literal.js';

const ACTIVE = LIFT_JOB_STATES.filter(state => !(TERMINAL_LIFT_JOB_STATES as readonly string[]).includes(state));
const WITHOUT_EFFECT = LIFT_JOB_FAILURE_CODES.filter(code => getLiftJobFailurePolicy(code).provenIneffective);

/** One way each in which a job is unfinished: its rows, and a condition on their values. */
const UNFINISHED: ReadonlyArray<readonly [rows: string, condition?: string]> = [
  [`?job <${CONTROL_STATUS}> ?state .`, `?state IN (${ACTIVE.map(literal).join(', ')})`],
  [`?job <${CONTROL_STATUS}> "failed" ; <${CONTROL_FAILURE_RESOLUTION}> "retry_recovery" .`],
  ...[CONTROL_NEXT_RETRY_AT, CONTROL_TX_HASH_CHECKED].map(row => [`?job <${CONTROL_STATUS}> "failed" ; <${row}> ?value .`] as const),
  ...[CONTROL_TX_HASH, CONTROL_INCLUDED_AT].map(row => [
    `?job <${CONTROL_STATUS}> "failed" ; <${row}> ?value ; <${CONTROL_FAILURE_CODE}> ?code .`, `?code NOT IN (${WITHOUT_EFFECT.map(literal).join(', ')})`,
  ] as const),
];

/**
 * SPARQL that binds `?shareInUse` to the share operation id of every queued
 * publish that is not finished: it is under way, or it failed and the queue
 * takes it up again by itself or has yet to learn what became of its
 * transaction. With `among`, only to these ids. The same rule as `isUnfinished`
 * in expired-share.ts, over the job's rows and not its payload: a failed job
 * counts with an earlier transaction that the payload calls accounted for.
 *
 * The conditions stand outside the `GRAPH` block: with one inside, Oxigraph
 * goes through all jobs for each id.
 */
export function unfinishedPublishPattern(among?: readonly string[]): string {
  const ids = among ? `VALUES ?shareInUse { ${among.map(sparqlString).join(' ')} } ` : '';
  return UNFINISHED.map(([rows, condition]) => `{ ${ids}GRAPH <${DEFAULT_CONTROL_GRAPH_URI}> {
      ?request <${CONTROL_SHARE_OPERATION_ID}> ?shareInUse . ?job <${CONTROL_HAS_REQUEST}> ?request . ${rows} }${condition ? ` FILTER(${condition})` : ''} }`).join(' UNION ');
}

/** SPARQL that binds `?queued` to each job, finished or not, whose publish is of one of these shares. */
export const queuedPublishPattern = (shareOperationIds: readonly string[]): string =>
  `{ VALUES ?queuedShare { ${shareOperationIds.map(sparqlString).join(' ')} } GRAPH <${DEFAULT_CONTROL_GRAPH_URI}> {
      ?request <${CONTROL_SHARE_OPERATION_ID}> ?queuedShare . ?queued <${CONTROL_HAS_REQUEST}> ?request } }`;

/** The share operation ids of all queued publishes that are not finished, or those of `among`. Asked in the lane of the caller. */
export async function readUnfinishedPublishShares(store: TripleStore, among?: readonly string[]): Promise<string[]> {
  if (among?.length === 0) return [];
  const found = await store.query(`SELECT DISTINCT ?shareInUse WHERE { ${unfinishedPublishPattern(among)} }`, { source: 'publisher.asyncLift.unfinishedShares' });
  if (found.type !== 'bindings') throw new Error('The queued publishes cannot be read');
  return [...new Set(found.bindings.flatMap(row => stripOptionalLiteral(row['shareInUse']) ?? []))];
}
