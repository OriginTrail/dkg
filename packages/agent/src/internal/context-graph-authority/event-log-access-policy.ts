// SPDX-License-Identifier: Apache-2.0
import type { ContextGraphEventLogReadAuthority } from '@origintrail-official/dkg-chain';

import { runBoundedOperation } from '../../bounded-operation.js';
import type { LiveOnChainAccessPolicyState } from './context-graph-access-policy.js';
import {
  resolveFinalizedOnChainAccessPolicyState,
  type FinalizedOnChainAccessPolicyDependencies,
  type FinalizedOnChainAccessPolicyState,
} from './finalized-context-graph-access-policy.js';
import { finalizedContextGraphSnapshotMismatchV1 } from './finalized-context-graph-binding.js';

/** Whether a roster from the event log lets this query's caller in. */
export type AcceptsEventLogRoster = (participantAgents: readonly string[]) => boolean;

/** A roster from the event log answers the one query it was read for and is not kept for others. */
export type QueryOnChainAccessPolicyState =
  | FinalizedOnChainAccessPolicyState
  | (Extract<LiveOnChainAccessPolicyState, { kind: 'available' }> & { readonly fromEventLog: true });

type FinalizedReadOptions = Parameters<typeof resolveFinalizedOnChainAccessPolicyState>[2];

/**
 * The finalized access policy, and for a query of this node's own user
 * (`acceptsEventLogRoster` is set) the node's event log behind it.
 *
 * The log can be up to 18 seconds old, so it only ever lets a caller in. A
 * switched-off graph, another graph's name, a caller who is not in the roster
 * and every fact the log can't prove leave the answer to the current-state read
 * that the caller makes on `undefined`: a member who was just added is not
 * refused, and a refusal is as current as before.
 */
export async function resolveQueryOnChainAccessPolicyState(
  dependencies: FinalizedOnChainAccessPolicyDependencies,
  onChainId: bigint,
  options: FinalizedReadOptions & { acceptsEventLogRoster?: AcceptsEventLogRoster },
): Promise<QueryOnChainAccessPolicyState | undefined> {
  const { acceptsEventLogRoster, ...finalizedOptions } = options;
  const finalized = await resolveFinalizedOnChainAccessPolicyState(dependencies, onChainId, finalizedOptions);
  const reader = dependencies.indexReader;
  if (finalized !== undefined || acceptsEventLogRoster === undefined
    || options.readMode !== 'finalized-index' || options.requireLiveRosterForPrivate === true
    || reader?.readContextGraphReadAuthorityFromEventLog === undefined) return finalized;
  options.signal?.throwIfAborted();
  const nameHash = dependencies.expectedNameHash();
  if (nameHash === undefined) return undefined;
  let logged: ContextGraphEventLogReadAuthority | undefined;
  try {
    logged = await runBoundedOperation(
      (signal) => reader.readContextGraphReadAuthorityFromEventLog!(onChainId, { signal }),
      { label: `readContextGraphReadAuthorityFromEventLog(${onChainId})`, timeoutMs: dependencies.requestTimeoutMs, signal: options.signal },
    );
  } catch {
    return undefined;
  }
  if (logged === undefined
    || finalizedContextGraphSnapshotMismatchV1(logged, { onChainId, nameHash }) !== undefined) return undefined;
  if (logged.accessPolicy === 0) return { kind: 'available', accessPolicy: 0, fromEventLog: true };
  return logged.accessPolicy === 1 && acceptsEventLogRoster(logged.participantAgents)
    ? { kind: 'available', accessPolicy: 1, participantAgents: logged.participantAgents, fromEventLog: true }
    : undefined;
}
