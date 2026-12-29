// SPDX-License-Identifier: Apache-2.0

/**
 * A shared-memory recovery that meets the fence of this node's own legacy boundary is refused, and what the peer sent is
 * dropped. It is tried again once, from the same peer, as soon as its round has ended and that fence is down: a round goes
 * on with its other assets, and a retry beside it would ask for the same content. From the first refusal in a graph until
 * its retry has ended, another refusal there starts none. After the round, a fence that stays up for
 * {@link RECOVERY_FENCE_WAIT_MS} is not waited for.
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

/** The resolver for one round. `onFenced` hears of the first write that a fence refuses; what it returns runs when the round has ended. */
export function tellingOfFence(
  resolve: DurableRootAtomicCompanionResolver | undefined, onFenced: ((write: FencedWrite) => () => void) | undefined,
): Readonly<{ resolve: DurableRootAtomicCompanionResolver | undefined; roundEnded: () => void }> {
  let whenEnded: (() => void) | undefined;
  const telling: DurableRootAtomicCompanionResolver = (write) => {
    try {
      return resolve?.(write);
    } catch (error) {
      if (isRfc64LegacySwmBoundaryRetirementInProgressError(error)) whenEnded ??= onFenced?.(write);
      throw error;
    }
  };
  return { resolve: resolve && telling, roundEnded: () => whenEnded?.() };
}

/** Claims the graph's one retry. The function that comes back starts the wait for the fence, and must be called when the refused round has ended. */
export function recoverAfterFence(
  agent: DKGAgent, ports: RecoveryAfterFencePorts, peerId: string, { contextGraphId, kaUal }: FencedWrite,
): () => void {
  const graphs = retrying.get(agent) ?? new Set<string>();
  retrying.set(agent, graphs);
  if (graphs.has(contextGraphId)) return () => undefined;
  graphs.add(contextGraphId);
  const end = () => { graphs.delete(contextGraphId); };
  const retry = async (signal: AbortSignal): Promise<void> => {
    const waited = await awaitRfc64LateLegacySwmBoundaryAdmissionV1(agent, contextGraphId, kaUal, RECOVERY_FENCE_WAIT_MS);
    if (
      waited !== 'unfenced' || signal.aborted || !ports.isSubscribed(contextGraphId)
      || !agent.node.libp2p.getPeers().some((peer) => peer.toString() === peerId)
    ) return end();
    ports.info(`Recovering shared memory of "${contextGraphId}" from ${peerId.slice(-8)} again: the fence that refused it is down`);
    // Not waited for: a stop ends it as it ends every other pull. Fresh: the flight of the refused round may still be there.
    void agent.syncSharedMemoryFromPeerDetailed(peerId, [contextGraphId], { source: 'reconcile', freshSnapshot: true }).then(end, end);
  };
  return () => {
    const accepted = NO_CALLER.runInAsyncScope(() => ports.background.scheduleKeyed(
      `recovery-after-fence\0${contextGraphId}\0${kaUal}\0${peerId}`, (signal) => retry(signal).catch((error: unknown) => { end(); throw error; }),
    ));
    if (!accepted) end();
  };
}
