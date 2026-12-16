// SPDX-License-Identifier: Apache-2.0

import {
  type OperationContext,
  type PeerResolver,
} from '@origintrail-official/dkg-core';
import { verifiedCuratorDialAddress } from './curator-dial-address.js';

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
): boolean | Promise<boolean> {
  throwIfAborted(signal);
  if (agent.node.libp2p.getConnections().some((connection) => (
    connection.remotePeer.toString() === curatorPeerId
  ))) return true;
  return connectCurator(agent, curatorPeerId, signal, ctx, throwIfAborted, addressHint);
}

async function connectCurator(
  agent: CuratorPeerConnectionAgent,
  curatorPeerId: string,
  signal: AbortSignal | undefined,
  ctx: OperationContext,
  throwIfAborted: (signal: AbortSignal | undefined) => void,
  addressHint?: string,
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
      // Every route tried and why it failed; the warning below names the last one only.
      log: (message) => agent.log.debug(ctx, message),
    });
    throwIfAborted(signal);
    return outcome.status === 'connected';
  } catch (error) {
    throwIfAborted(signal);
    agent.log.warn(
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

/** A confirmed member no longer runs the pending-metadata recovery that
 * normally uses its curator's address. Recover the transport only, one
 * curator at a time. The caller has already checked membership and authority. */
export async function reconnectRestoredCurators(
  agent: CuratorPeerConnectionAgent,
  addresses: ReadonlyMap<string, string>,
  stopped: AbortSignal,
  ctx: OperationContext,
): Promise<void> {
  for (const [peer, address] of addresses) {
    if (stopped.aborted) return;
    try {
      const signal = AbortSignal.any([stopped, AbortSignal.timeout(25_000)]);
      await ensureCuratorConnected(agent, peer, signal, ctx, s => s?.throwIfAborted(), address);
    } catch {
      if (!stopped.aborted) agent.log.debug(ctx, `Deferred curator reconnect for ${peer.slice(-8)}`);
    }
  }
}
