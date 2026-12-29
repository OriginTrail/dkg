// SPDX-License-Identifier: Apache-2.0

/**
 * A shared-memory recovery that meets the fence of this node's own legacy boundary is refused, and what the peer sent is
 * dropped. It is tried again once, from the same peer, as soon as that fence is down. While one retry of a graph waits or
 * runs, another refusal in the graph starts none. A fence that stays up for {@link RECOVERY_FENCE_WAIT_MS} is not waited for.
 */
import { AsyncResource } from 'node:async_hooks';
import { isRfc64LegacySwmBoundaryRetirementInProgressError } from '@origintrail-official/dkg-core';
import type { DurableRootAtomicCompanionResolver } from '@origintrail-official/dkg-publisher';
import type { DKGAgent } from '../dkg-agent.js';
import type { Rfc64BackgroundWorkDispatcherV1 } from '../rfc64/background-work-dispatcher-v1.js';
import { awaitRfc64LateLegacySwmBoundaryAdmissionV1 } from '../rfc64/legacy-swm-boundary-v1.js';

export const RECOVERY_FENCE_WAIT_MS = 60_000;

interface RecoveryAfterFencePorts {
  readonly background: Rfc64BackgroundWorkDispatcherV1;
  isSubscribed(contextGraphId: string): boolean;
  info(message: string): void;
}

type FencedWrite = Readonly<{ contextGraphId: string; kaUal: string }>;

/** The retry belongs to no caller: not to the slot, the source or the import round of the recovery that was refused. */
const NO_CALLER = new AsyncResource('RecoveryAfterFence');
const retrying = new WeakMap<DKGAgent, Set<string>>();

/** The resolver as it is, telling of each write that a fence refuses. */
export function tellingOfFence(
  resolve: DurableRootAtomicCompanionResolver | undefined, onFenced: ((write: FencedWrite) => void) | undefined,
): DurableRootAtomicCompanionResolver | undefined {
  if (resolve === undefined || onFenced === undefined) return resolve;
  return (write) => {
    try {
      return resolve(write);
    } catch (error) {
      if (isRfc64LegacySwmBoundaryRetirementInProgressError(error)) onFenced(write);
      throw error;
    }
  };
}

export function recoverAfterFence(
  agent: DKGAgent, ports: RecoveryAfterFencePorts, peerId: string, { contextGraphId, kaUal }: FencedWrite,
): void {
  const graphs = retrying.get(agent) ?? new Set<string>();
  retrying.set(agent, graphs);
  if (graphs.has(contextGraphId)) return;
  graphs.add(contextGraphId);
  const end = () => { graphs.delete(contextGraphId); };
  const retry = async (signal: AbortSignal): Promise<void> => {
    const waited = await awaitRfc64LateLegacySwmBoundaryAdmissionV1(agent, contextGraphId, kaUal, RECOVERY_FENCE_WAIT_MS);
    if (
      waited !== 'unfenced' || signal.aborted || !ports.isSubscribed(contextGraphId)
      || !agent.node.libp2p.getPeers().some((peer) => peer.toString() === peerId)
    ) return end();
    ports.info(`Recovering shared memory of "${contextGraphId}" from ${peerId.slice(-8)} again: the fence that refused it is down`);
    // Not waited for: a stop ends it as it ends every other pull. Fresh: the refused round may still run.
    void agent.syncSharedMemoryFromPeerDetailed(peerId, [contextGraphId], { source: 'reconcile', freshSnapshot: true }).then(end, end);
  };
  const accepted = NO_CALLER.runInAsyncScope(() => ports.background.scheduleKeyed(
    `recovery-after-fence\0${contextGraphId}\0${kaUal}\0${peerId}`, (signal) => retry(signal).catch((error: unknown) => { end(); throw error; }),
  ));
  if (!accepted) end();
}
