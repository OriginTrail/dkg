// SPDX-License-Identifier: Apache-2.0

import {
  type OperationContext,
  type PeerResolver,
} from '@origintrail-official/dkg-core';
import { verifiedCuratorDialAddress } from './curator-dial-address.js';
import { forgetLogMessages, isNewLogMessage } from './internal/repeated-log-messages.js';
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
): boolean | Promise<boolean> {
  throwIfAborted(signal);
  if (isCuratorConnected(agent, curatorPeerId)) {
    forgetLogMessages(agent, dialSubject(curatorPeerId));
    return true;
  }
  return connectCurator(agent, curatorPeerId, signal, ctx, throwIfAborted, addressHint);
}

const dialSubject = (curatorPeerId: string): string => `dial ${curatorPeerId}`;

function isCuratorConnected(agent: CuratorPeerConnectionAgent, curatorPeerId: string): boolean {
  return agent.node.libp2p.getConnections().some((connection) => (
    connection.remotePeer.toString() === curatorPeerId
  ));
}

async function connectCurator(
  agent: CuratorPeerConnectionAgent,
  curatorPeerId: string,
  signal: AbortSignal | undefined,
  ctx: OperationContext,
  throwIfAborted: (signal: AbortSignal | undefined) => void,
  addressHint: string | undefined,
): Promise<boolean> {
  try {
    const connected = await dialCurator(agent, curatorPeerId, signal, ctx, addressHint);
    throwIfAborted(signal);
    if (connected) forgetLogMessages(agent, dialSubject(curatorPeerId));
    return connected;
  } catch (error) {
    throwIfAborted(signal);
    const message = dialFailure(curatorPeerId, error);
    // Shares of a graph whose curator is offline come here again and again.
    agent.log[isNewLogMessage(agent, dialSubject(curatorPeerId), message) ? 'warn' : 'debug'](ctx, message);
    return false;
  }
}

/** One attempt. The caller decides what a failure means and how loudly to log it. */
export async function dialCurator(
  agent: CuratorPeerConnectionAgent,
  curatorPeerId: string,
  signal: AbortSignal | undefined,
  ctx: OperationContext,
  addressHint: string | undefined,
): Promise<boolean> {
  const outcome = await agent.peerResolver.connect(curatorPeerId, {
    signal,
    recovery: {
      verifiedInitialAddress: verifiedCuratorDialAddress(addressHint, curatorPeerId),
      initialTimeoutMs: 5_000,
      cachedTimeoutMs: 5_000,
      resolverTimeoutMs: 15_000,
    },
    perStepTimeoutMs: 5_000,
    candidateTimeoutMs: 5_000,
    // Every route tried and why it failed; the caller's message names the last one only.
    log: (message) => agent.log.debug(ctx, message),
  });
  return outcome.status === 'connected';
}

function dialFailure(curatorPeerId: string, error: unknown): string {
  return `Failed to dial curator ${curatorPeerId.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`;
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

/** The curator of a restored graph, with its address if the approval saved one. */
export interface RestoredCurator {
  readonly contextGraphId: string;
  readonly curatorPeerId: string;
  readonly address: string | undefined;
}

interface RestoredMemberAgent extends CuratorPeerConnectionAgent {
  readonly subscribedContextGraphs: ReadonlyMap<string, { readonly subscribed?: boolean }>;
}

/** A curator to reach again: for which graphs, where they last saw it, and how often it was tried. */
interface OfflineCurator {
  readonly graphs: Set<string>;
  readonly addresses: Set<string>;
  tries: number;
}

/** The curators each running node still has to reach. A node has a new stop signal every time it starts. */
const offlineCurators = new WeakMap<AbortSignal, Map<string, OfflineCurator>>();

/** A confirmed member no longer runs the pending-metadata recovery that
 * normally uses its curator's address. Recover the transport only, one
 * curator at a time. The caller has already checked membership and authority.
 * A curator can be down just then, for example while both nodes update, so
 * the ones not reached are tried again until each has been connected, the
 * node no longer takes part in any of its graphs, or the node stops. Graphs of
 * one curator can have saved different addresses, and only some may still
 * work, so each try starts with the next one. If none was saved, the lookup by
 * peer id has to find the curator.
 * A node has one such loop: while it runs, further calls only add to it.
 * Only a curator's first failure is logged as a warning. */
export async function reconnectRestoredCurators(
  agent: RestoredMemberAgent,
  restored: Iterable<RestoredCurator>,
  stopped: AbortSignal,
  ctx: OperationContext,
): Promise<void> {
  const running = offlineCurators.get(stopped);
  const offline = running ?? new Map<string, OfflineCurator>();
  for (const { contextGraphId, curatorPeerId, address } of restored) {
    const curator: OfflineCurator = offline.get(curatorPeerId) ?? { graphs: new Set(), addresses: new Set(), tries: 0 };
    curator.graphs.add(contextGraphId);
    if (address) curator.addresses.add(address);
    offline.set(curatorPeerId, curator);
  }
  if (running) return;
  offlineCurators.set(stopped, offline);
  try {
    for (let round = 0; ; round += 1) {
      for (const [peer, curator] of offline) {
        if (stopped.aborted) return;
        // Its graphs may have been left since the start.
        const needed = [...curator.graphs].some((id) => agent.subscribedContextGraphs.get(id)?.subscribed);
        if (!needed || await tryCurator(agent, peer, curator, stopped, ctx)) offline.delete(peer);
      }
      if (offline.size === 0) return;
      // Ends at once when the node stops, and does not keep the process alive.
      await vmRecoveryRetryDelay(RECONNECT_PAUSES_MS[Math.min(round, RECONNECT_PAUSES_MS.length - 1)], stopped);
    }
  } finally {
    offlineCurators.delete(stopped);
  }
}

/** Whether the curator is connected now, through this try or any other path. Never throws. */
async function tryCurator(
  agent: CuratorPeerConnectionAgent,
  peer: string,
  curator: OfflineCurator,
  stopped: AbortSignal,
  ctx: OperationContext,
): Promise<boolean> {
  // Undefined if none was saved.
  const address: string | undefined = [...curator.addresses][curator.tries % curator.addresses.size];
  curator.tries += 1;
  let failure: unknown = 'no working address found';
  try {
    if (isCuratorConnected(agent, peer)) return true;
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(25_000)]);
    if (await dialCurator(agent, peer, signal, ctx, address)) return true;
  } catch (error) {
    failure = error;
  }
  if (!stopped.aborted) agent.log[curator.tries === 1 ? 'warn' : 'debug'](ctx, dialFailure(peer, failure));
  return false;
}
