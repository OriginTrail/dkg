// SPDX-License-Identifier: Apache-2.0

/**
 * #4505 — a Core that has no fitting public catalog for a private graph.
 *
 * Cores prove a private graph by its public catalog, which reaches them with
 * the request to confirm a publish. A Core that was off then, or joined later,
 * can't prove the asset. So on the VM reconcile timer a Core looks at its last
 * proof attempt: if that lacked fitting data and the asset has a catalog root
 * on the chain, it asks other Cores for the catalog. An answer is stored only
 * if its root is the one on the chain and it passes the same check as when the
 * Core confirms a publish; the prover's next tick then finds it.
 *
 * The chain holds a root per asset, the store one catalog per name of the
 * graph. Catalogs under different names lie side by side and the prover picks
 * the fitting one. Two different catalogs under the same name exist only after
 * publishes of an older kind; of those the store keeps the one asked for last,
 * here as after a confirmed publish. To keep both, each would need a graph of
 * its own that the prover, the confirm path and the catalog sync all know.
 */

import {
  catalogCommittedLeaves, catalogPartitionProblem, contextGraphCatalogUri, contextGraphDataUri, createOperationContext,
  type CatalogTriple,
} from '@origintrail-official/dkg-core';
import { fittingCatalogLeaves } from '@origintrail-official/dkg-random-sampling';
import { tryReplaceGraphAtomically, type Quad } from '@origintrail-official/dkg-storage';
import type { DKGAgent } from './dkg-agent.js';

/** Cores asked in one turn, one after the other; the next turn goes on with the ones after them. */
const CORES_PER_TURN = 3;
const CORE_TIMEOUT_MS = 15_000;
/** After a turn without a fitting catalog its root waits this long, then twice as long each time. */
const FIRST_PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 60 * 60_000;
/** The root itself is read again sooner: it can change, and an endpoint that lags behind answers as for a public asset. */
const LONGEST_LOOK_PAUSE_MS = 10 * 60_000;
const MAX_PAUSES = 1_000;
/** A catalog is about four short statements per name of the graph; a longer answer is refused. */
const MAX_CATALOG_QUADS = 500;
const MAX_CATALOG_BYTES = 1024 * 1024;

interface MissedAsset { readonly kaId: bigint; readonly cgId: bigint }
interface Pause { readonly until: number; readonly lengthMs: number }
interface RepairState {
  running: boolean;
  /**
   * The asset whose root was read last, and when to read it again. The last proof attempt
   * names the same asset until the next one, a public asset's too, and the timer fires every minute.
   */
  looked?: Pause & { readonly kaId: bigint };
  /** By graph and catalog root, the oldest turn first: when Cores may be asked for this root again. */
  readonly pauses: Map<string, Pause>;
}
const states = new WeakMap<DKGAgent, RepairState>();

/** One turn, called from the VM reconcile timer. Never throws. */
export async function repairSampledCatalog(agent: DKGAgent, signal: AbortSignal): Promise<void> {
  // An Edge has no prover, so it never gets past this line.
  const missed = agent.getRandomSamplingStatus().loop?.lastOutcome;
  if (missed?.kind !== 'kc-not-synced' && missed?.kind !== 'data-corrupted') return;
  const state: RepairState = states.get(agent) ?? { running: false, pauses: new Map() };
  states.set(agent, state);
  if (state.running) return;
  const connected = new Set(agent.node.libp2p.getConnections().map((connection) => connection.remotePeer.toString()));
  const cores = [...connected].filter((peerId) => agent['peerCapabilityRegistry'].supportsCore(peerId)).sort();
  if (cores.length === 0) return;

  state.running = true;
  try {
    await repair(agent, missed, cores, state, signal);
  } catch (err) {
    if (!signal.aborted) warn(agent, missed.cgId, err);
  } finally {
    state.running = false;
  }
}

async function repair(
  agent: DKGAgent, asset: MissedAsset, cores: string[], state: RepairState, signal: AbortSignal,
): Promise<void> {
  const { kaId, cgId } = asset;
  const { pauses } = state;
  const before = state.looked?.kaId === kaId ? state.looked : undefined;
  if (before && Date.now() < before.until) return;
  const look = pauseAfter(before, LONGEST_LOOK_PAUSE_MS);
  const lookAgain = (pause: Pause = look) => { state.looked = { ...look, kaId, until: Math.min(look.until, pause.until) }; };
  // Stands when the read fails, and when the fitting catalog is there and only the next proof is awaited.
  lookAgain();
  const root = await agent['chain'].getCatalogRoot?.(kaId);
  // No catalog root: a public asset, which VM reconcile fetches itself.
  if (!root || root.every((byte) => byte === 0)) return;
  const key = `${cgId}:${Buffer.from(root).toString('hex')}`;
  const pause = pauses.get(key);
  if (pause && Date.now() < pause.until) return lookAgain(pause);
  const held = await heldCatalog(agent, cgId);
  pauses.delete(key);
  if (fittingCatalogLeaves(catalogCommittedLeaves(held), root)) return;
  state.looked = undefined;

  const asked = agent.selectCatchupPeerWindow(cores, {
    maxPeers: CORES_PER_TURN, peerRotationKey: `sampled-catalog:${key}`,
  });
  const ctx = createOperationContext('sync');
  for (const core of asked.map(String)) {
    signal.throwIfAborted();
    try {
      const leaves = fittingCatalogLeaves(await fetchCatalog(agent, core, cgId, signal), root);
      const problem = leaves ? contentProblem(leaves, cgId) : `has no statements with the root of asset ${kaId}`;
      if (leaves && !problem) {
        const stored = await storeCatalog(agent, asset, root, held, leaves);
        agent['log'].info(ctx, stored
          ? `Stored the catalog of private graph ${cgId} from Core ${core}: it has the root of asset ${kaId}`
          : `Left the catalog of private graph ${cgId} as it is: it or the root of asset ${kaId} changed meanwhile`);
        return;
      }
      agent['log'].info(ctx, `The catalog of private graph ${cgId} from Core ${core} ${problem}`);
    } catch (err) {
      signal.throwIfAborted();
      warn(agent, cgId, err);
    }
  }
  const next = pauseAfter(pause, LONGEST_PAUSE_MS);
  pauses.set(key, next);
  lookAgain(next);
  if (pauses.size > MAX_PAUSES) pauses.delete(pauses.keys().next().value!);
}

function pauseAfter(last: Pause | undefined, longestMs: number): Pause {
  const lengthMs = last ? Math.min(last.lengthMs * 2, longestMs) : FIRST_PAUSE_MS;
  return { until: Date.now() + lengthMs, lengthMs };
}

/**
 * Replace what is held under the same name and keep the rest. While other Cores
 * were asked, a publish may have changed the root or, by its request to
 * confirm, the catalog: then nothing is written and the answer is false.
 */
async function storeCatalog(
  agent: DKGAgent, { kaId, cgId }: MissedAsset, root: Uint8Array, heldBefore: readonly Quad[], leaves: readonly CatalogTriple[],
): Promise<boolean> {
  const rootNow = await agent['chain'].getCatalogRoot!(kaId);
  const held = await heldCatalog(agent, cgId);
  if (!Buffer.from(rootNow).equals(root) || fingerprint(held) !== fingerprint(heldBefore)) return false;
  const graph = contextGraphCatalogUri(String(cgId));
  const otherNames = held.filter((quad) => quad.subject !== leaves[0]!.subject);
  if (!await tryReplaceGraphAtomically(agent.store, graph, [...otherNames, ...leaves].map((quad) => ({ ...quad, graph })))) {
    throw new Error('the store cannot replace a graph in one step');
  }
  await agent.store.flush?.();
  return true;
}

const fingerprint = (quads: readonly Quad[]): string => JSON.stringify(
  quads.map((quad) => [quad.subject, quad.predicate, quad.object].join(' ')).sort(),
);

async function heldCatalog(agent: DKGAgent, cgId: bigint): Promise<Quad[]> {
  const graph = contextGraphCatalogUri(String(cgId));
  const result = await agent.store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
  if (result.type !== 'quads') throw new Error('the store did not return the held catalog');
  return result.quads;
}

/** The same check as when this Core confirms a publish. The name is the one the statements give, as it is in that request. */
function contentProblem(leaves: readonly CatalogTriple[], cgId: bigint): string | undefined {
  const prefix = contextGraphDataUri('');
  const subject = leaves[0]!.subject;
  return catalogPartitionProblem(leaves, subject.startsWith(prefix) ? [String(cgId), subject.slice(prefix.length)] : [String(cgId)]);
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
    signal, forceFreshSession: true, ephemeralRequesterState: true,
    maxAcceptedQuads: MAX_CATALOG_QUADS, maxAcceptedHeapBytesEstimate: MAX_CATALOG_BYTES,
  });
  return answer.completed ? catalogCommittedLeaves(answer.quads.filter((quad) => quad.graph === graph)) : [];
}

function warn(agent: DKGAgent, cgId: bigint, err: unknown): void {
  agent['log'].warn(createOperationContext('sync'),
    `Could not get the catalog of context graph ${cgId}: ${err instanceof Error ? err.message : String(err)}`);
}
