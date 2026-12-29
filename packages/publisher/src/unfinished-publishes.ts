// SPDX-License-Identifier: Apache-2.0
import {
  CONTROL_FAILURE_CODE, CONTROL_FAILURE_RESOLUTION, CONTROL_HAS_REQUEST, CONTROL_INCLUDED_AT, CONTROL_NEXT_RETRY_AT, CONTROL_SHARE_OPERATION_ID,
  CONTROL_STATUS, CONTROL_TX_HASH, CONTROL_TX_HASH_CHECKED, DEFAULT_CONTROL_GRAPH_URI, literal,
} from './async-lift-control-plane.js';
import { LIFT_JOB_FAILURE_CODES, getLiftJobFailurePolicy } from './lift-job-failures.js';
import { LIFT_JOB_STATES, TERMINAL_LIFT_JOB_STATES } from './lift-job-states.js';

const ACTIVE = LIFT_JOB_STATES.filter(state => !(TERMINAL_LIFT_JOB_STATES as readonly string[]).includes(state));
const WITHOUT_EFFECT = LIFT_JOB_FAILURE_CODES.filter(code => getLiftJobFailurePolicy(code).provenIneffective);

/**
 * SPARQL group-body conditions that hold when a queued publish of the share
 * operation `shareOperationId` (a term, or a variable that the caller binds) is
 * not finished: it is under way, or it failed and the queue takes it up again by
 * itself or has yet to learn what became of its transaction. The same as
 * `isUnfinished` in expired-share.ts, for a query over many shares. It reads the
 * job's rows and not its payload, so a failed job counts with an earlier
 * transaction that the payload calls accounted for.
 *
 * One `EXISTS` in the other leads from the share to its request, its job and the
 * job's state. As one group, Oxigraph goes through all jobs for each share.
 */
export function unfinishedPublishPattern(shareOperationId: string, suffix: string): string {
  const [job, request, value, code] = ['Job', 'Request', 'Value', 'Code'].map(name => `?publish${name}${suffix}`);
  const queue = `GRAPH <${DEFAULT_CONTROL_GRAPH_URI}>`;
  const failed = `${job} <${CONTROL_STATUS}> "failed"`;
  return `${queue} { ${request} <${CONTROL_SHARE_OPERATION_ID}> ${shareOperationId} }
    FILTER EXISTS { ${queue} { ${job} <${CONTROL_HAS_REQUEST}> ${request} }
      FILTER EXISTS { ${queue} {
        { ${job} <${CONTROL_STATUS}> ${value} FILTER(${value} IN (${ACTIVE.map(literal).join(', ')})) }
        UNION { ${failed} ; <${CONTROL_FAILURE_RESOLUTION}> "retry_recovery" }
        UNION { ${failed} ; <${CONTROL_NEXT_RETRY_AT}> ${value} }
        UNION { ${failed} ; <${CONTROL_TX_HASH_CHECKED}> ${value} }
        UNION { ${failed} ; <${CONTROL_TX_HASH}>|<${CONTROL_INCLUDED_AT}> ${value} ; <${CONTROL_FAILURE_CODE}> ${code}
          FILTER(${code} NOT IN (${WITHOUT_EFFECT.map(literal).join(', ')})) }
      } }
    }`;
}
