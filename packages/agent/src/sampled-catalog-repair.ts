// SPDX-License-Identifier: Apache-2.0

/**
 * #4505 — a Core that has no fitting public catalog for a private graph.
 *
 * Cores prove a private graph by its public catalog, which reaches them with
 * the request to confirm a publish. A Core that was off then, or joined later,
 * can't prove the asset. So on the VM reconcile timer a Core looks at its last
 * proof attempt: if that lacked fitting data and the asset has a catalog root
 * on the chain, it asks other Cores for the catalog. An answer is stored only
 * if its root is the one on the chain; the prover's next tick then finds it.
 */

import {
  catalogCommittedLeaves, computeCatalogRoot, contextGraphCatalogUri, createOperationContext, type CatalogTriple,
} from '@origintrail-official/dkg-core';
import { CatalogLeavesMissingError, extractCatalogLeavesFromStore } from '@origintrail-official/dkg-random-sampling';
import type { DKGAgent } from './dkg-agent.js';

/** Cores asked in one turn, one after the other; the next turn goes on with the ones after them. */
const CORES_PER_TURN = 3;
const CORE_TIMEOUT_MS = 15_000;
/** After a turn without a fitting catalog the graph waits this long, then twice as long each time. */
const FIRST_PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 60 * 60_000;
/** A catalog is a handful of statements about the graph; a longer answer is refused. */
const MAX_CATALOG_QUADS = 10_000;

interface RepairState {
  running: boolean;
  /** Graphs that no asked Core could help with, by on-chain id. */
  readonly pauses: Map<bigint, { readonly until: number; readonly lengthMs: number }>;
}
const states = new WeakMap<DKGAgent, RepairState>();

/** One turn, called from the VM reconcile timer. Never throws. */
export async function repairSampledCatalog(agent: DKGAgent, signal: AbortSignal): Promise<void> {
  // An Edge has no prover, so it never gets past this line.
  const missed = agent.getRandomSamplingStatus().loop?.lastOutcome;
  if (missed?.kind !== 'kc-not-synced' && missed?.kind !== 'data-corrupted') return;
  const { kaId, cgId } = missed;
  const state: RepairState = states.get(agent) ?? { running: false, pauses: new Map() };
  states.set(agent, state);
  const pause = state.pauses.get(cgId);
  if (state.running || (pause && Date.now() < pause.until)) return;
  const connected = new Set(agent.node.libp2p.getConnections().map((connection) => connection.remotePeer.toString()));
  const cores = [...connected].filter((peerId) => agent['peerCapabilityRegistry'].supportsCore(peerId)).sort();
  if (cores.length === 0) return;

  state.running = true;
  let fits = false;
  try {
    fits = await ensureFittingCatalog(agent, kaId, cgId, cores, signal);
  } catch (err) {
    if (!signal.aborted) warn(agent, cgId, err);
  } finally {
    state.running = false;
  }
  if (fits) state.pauses.delete(cgId);
  else if (!signal.aborted) {
    const lengthMs = pause ? Math.min(pause.lengthMs * 2, LONGEST_PAUSE_MS) : FIRST_PAUSE_MS;
    state.pauses.set(cgId, { until: Date.now() + lengthMs, lengthMs });
  }
}

/** Whether the store holds the catalog with the asset's root on the chain, after asking for it if need be. */
async function ensureFittingCatalog(
  agent: DKGAgent, kaId: bigint, cgId: bigint, cores: string[], signal: AbortSignal,
): Promise<boolean> {
  const root = await agent['chain'].getCatalogRoot?.(kaId);
  // No catalog root: a public asset, which VM reconcile fetches itself.
  if (!root || root.every((byte) => byte === 0)) return false;
  const fits = (leaves: readonly CatalogTriple[]) => leaves.length > 0
    && Buffer.from(root).equals(computeCatalogRoot(leaves).root);
  if (fits(await heldCatalog(agent, cgId))) return true;

  const ctx = createOperationContext('sync');
  const graph = contextGraphCatalogUri(String(cgId));
  const asked = agent.selectCatchupPeerWindow(cores, {
    maxPeers: CORES_PER_TURN, peerRotationKey: `sampled-catalog:${cgId}`,
  });
  for (const core of asked) {
    signal.throwIfAborted();
    let leaves: CatalogTriple[];
    try {
      leaves = await fetchCatalog(agent, core.toString(), cgId, signal);
    } catch (err) {
      signal.throwIfAborted();
      warn(agent, cgId, err);
      continue;
    }
    if (!fits(leaves)) {
      agent['log'].info(ctx, `Core ${core} has no catalog of private graph ${cgId} with the root of asset ${kaId}`);
      continue;
    }
    // The root covers the whole graph, so nothing else may stay in it.
    await agent.store.dropGraph(graph);
    await agent.store.insert(leaves.map((leaf) => ({ ...leaf, graph })));
    await agent.store.flush?.();
    agent['log'].info(ctx, `Stored the catalog of private graph ${cgId} from Core ${core}: it has the root of asset ${kaId}`);
    return true;
  }
  return false;
}

async function heldCatalog(agent: DKGAgent, cgId: bigint): Promise<CatalogTriple[]> {
  try {
    return await extractCatalogLeavesFromStore({ store: agent.store, contextGraphId: cgId });
  } catch (err) {
    if (err instanceof CatalogLeavesMissingError) return [];
    throw err;
  }
}

/** The committed part of a Core's catalog, not checked yet; empty if the Core can't be asked or its answer is partial. */
async function fetchCatalog(agent: DKGAgent, core: string, cgId: bigint, lifetime: AbortSignal): Promise<CatalogTriple[]> {
  const ctx = createOperationContext('sync');
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(CORE_TIMEOUT_MS)]);
  if (!await agent.ensurePeerAdmittedForRecovery(core, ctx, 'Catalog repair', signal)
    || !await agent.waitForSyncProtocol(core, signal)) return [];
  const graph = contextGraphCatalogUri(String(cgId));
  // Every question starts at the first row: a kept position would leave rows out, and the root would not fit.
  const answer = await agent.fetchSyncPages(ctx, core, String(cgId), false, 'catalog', graph, Date.now() + CORE_TIMEOUT_MS, {
    signal, forceFreshSession: true, ephemeralRequesterState: true, maxAcceptedQuads: MAX_CATALOG_QUADS,
  });
  return answer.completed ? catalogCommittedLeaves(answer.quads.filter((quad) => quad.graph === graph)) : [];
}

function warn(agent: DKGAgent, cgId: bigint, err: unknown): void {
  agent['log'].warn(createOperationContext('sync'),
    `Could not get the catalog of private graph ${cgId}: ${err instanceof Error ? err.message : String(err)}`);
}
