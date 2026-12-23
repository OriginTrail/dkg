// SPDX-License-Identifier: Apache-2.0

import {
  type OperationContext,
  type PeerResolver,
} from '@origintrail-official/dkg-core';
import { verifiedCuratorDialAddress } from './curator-dial-address.js';
import { vmRecoveryRetryDelay } from './vm-recovery-pass-authority.js';

interface CuratorPeerConnectionAgent {
  readonly node: { libp2p: { getConnections(): Array<{ remotePeer: { toString(): string } }> } };
  readonly peerResolver: Pick<PeerResolver, 'connect'>;
  readonly log: {
    warn(ctx: OperationContext, message: string): void;
    debug(ctx: OperationContext, message: string): void;
  };
}

export function ensureCuratorConnected(
  agent: CuratorPeerConnectionAgent,
  curatorPeerId: string,
  signal: AbortSignal | undefined,
  ctx: OperationContext,
  throwIfAborted: (signal: AbortSignal | undefined) => void,
  addressHint?: string,
  failureLevel: 'warn' | 'debug' = 'warn',
): boolean | Promise<boolean> {
  throwIfAborted(signal);
  if (agent.node.libp2p.getConnections().some((connection) => (
    connection.remotePeer.toString() === curatorPeerId
  ))) return true;
  return connectCurator(agent, curatorPeerId, signal, ctx, throwIfAborted, addressHint, failureLevel);
}

async function connectCurator(
  agent: CuratorPeerConnectionAgent,
  curatorPeerId: string,
  signal: AbortSignal | undefined,
  ctx: OperationContext,
  throwIfAborted: (signal: AbortSignal | undefined) => void,
  addressHint: string | undefined,
  failureLevel: 'warn' | 'debug',
): Promise<boolean> {
  const verifiedAddress = verifiedCuratorDialAddress(addressHint, curatorPeerId);
  try {
    const outcome = await agent.peerResolver.connect(curatorPeerId, {
      signal,
      recovery: {
        verifiedInitialAddress: verifiedAddress,
        initialTimeoutMs: 5_000,
        cachedTimeoutMs: 5_000,
        resolverTimeoutMs: 15_000,
      },
      perStepTimeoutMs: 5_000,
      candidateTimeoutMs: 5_000,
      // Every route tried and why it failed; the message below names the last one only.
      log: (message) => agent.log.debug(ctx, message),
    });
    throwIfAborted(signal);
    return outcome.status === 'connected';
  } catch (error) {
    throwIfAborted(signal);
    agent.log[failureLevel](
      ctx,
      `Failed to dial curator ${curatorPeerId.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/** Dial recovery cannot prevent Messenger from durably accepting an offline join. */
export async function recoverCuratorConnectionBeforeQueueing(
  agent: CuratorPeerConnectionAgent,
  curatorPeerId: string,
  signal: AbortSignal,
  ctx: OperationContext,
): Promise<void> {
  try {
    await ensureCuratorConnected(agent, curatorPeerId, signal, ctx, (abort) => abort?.throwIfAborted());
  } catch (error) {
    agent.log.warn(ctx, `Curator connection recovery deferred: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Pauses before the curators that did not answer are tried again; the last one repeats. */
const RECONNECT_PAUSES_MS = [1, 2, 5, 10, 20].map((minutes) => minutes * 60_000);

/** A confirmed member no longer runs the pending-metadata recovery that
 * normally uses its curator's address. Recover the transport only, one
 * curator at a time. The caller has already checked membership and authority.
 * A curator can be down just then, for example while both nodes update, so
 * the ones not reached are tried again until each has been connected or the
 * node stops. Only a curator's first failure is logged as a warning. */
export async function reconnectRestoredCurators(
  agent: CuratorPeerConnectionAgent,
  addresses: ReadonlyMap<string, string>,
  stopped: AbortSignal,
  ctx: OperationContext,
): Promise<void> {
  const offline = new Map(addresses);
  for (let round = 0; ; round += 1) {
    for (const [peer, address] of offline) {
      if (stopped.aborted) return;
      try {
        const signal = AbortSignal.any([stopped, AbortSignal.timeout(25_000)]);
        const connected = await ensureCuratorConnected(
          agent, peer, signal, ctx, s => s?.throwIfAborted(), address, round === 0 ? 'warn' : 'debug',
        );
        if (connected) offline.delete(peer);
      } catch {
        if (!stopped.aborted) agent.log.debug(ctx, `Deferred curator reconnect for ${peer.slice(-8)}`);
      }
    }
    if (offline.size === 0) return;
    // Ends at once when the node stops, and does not keep the process alive.
    await vmRecoveryRetryDelay(RECONNECT_PAUSES_MS[Math.min(round, RECONNECT_PAUSES_MS.length - 1)], stopped);
  }
}
