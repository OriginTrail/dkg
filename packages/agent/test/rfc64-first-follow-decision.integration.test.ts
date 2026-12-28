// SPDX-License-Identifier: Apache-2.0

/**
 * Just after a start, a node has not yet decided whether it follows a saved
 * graph: the decision waits for the finalized authority index. Its shared
 * memory is pending then, not refused. A graph it has decided once not to
 * follow keeps the empty answer, also while that is looked at again.
 */
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { contextGraphDataGraphUri, type ContextGraphIdV1 } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DKGAgent } from '../src/index.js';
import {
  createRfc64RolloutAgentHarness,
  RFC64_ROLLOUT_AUTHOR as AUTHOR,
  RFC64_ROLLOUT_AUTHOR_WALLET as AUTHOR_WALLET,
} from './_helpers/rfc64-rollout-agent-harness.js';

const CG = `${AUTHOR}/first-follow-decision` as ContextGraphIdV1;
const NAME_HASH = ethers.keccak256(ethers.toUtf8Bytes(CG)).toLowerCase();
const READER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const COUNT = 'SELECT (COUNT(*) AS ?n) WHERE { ?s <urn:p> ?o }';
const VIEW = { contextGraphId: CG, view: 'shared-working-memory' as const, callerAgentAddress: READER };
const count = (n: number) => ({ bindings: [{ n: `"${n}"^^<http://www.w3.org/2001/XMLSchema#integer>` }] });
const WAIT = { code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true,
  source: 'registered-chain', reason: 'shared-memory-catalog-authority-pending' };
/** A saved subscription as startup installs it first: its identity, inactive. */
const SAVED = { name: CG, onChainId: '9', onChainHash: NAME_HASH, subscribed: false, coreHosted: false,
  synced: false, sharedMemorySynced: false, metaSynced: false };

const { startAgent, cleanup } = createRfc64RolloutAgentHarness();
afterEach(async () => { vi.restoreAllMocks(); await cleanup(); });

/** A started edge whose finalized authority batch can be held open. */
async function startEdge(name: string, explicitAccessPolicy: 'public' | null) {
  const snapshot = Object.freeze({
    chainId: '20430', governanceContract: '0x3333333333333333333333333333333333333333',
    contextGraphId: '9', owner: AUTHOR, active: true, accessPolicy: 0, publishPolicy: 0,
    publishAuthority: AUTHOR, publishAuthorityAccountId: '0', participantAgents: Object.freeze([AUTHOR]),
    nameHash: NAME_HASH, ownershipEra: '0', policyVersion: '0', rosterVersion: '0',
    sourceBlockNumber: '42', sourceBlockHash: `0x${'44'.repeat(32)}`,
  });
  const edge = await startAgent({ name, config: {
    chainAdapter: Object.assign(new NoChainAdapter(), { getContextGraphAuthoritySnapshot: async () => snapshot }),
    chainConfig: { rpcUrl: 'http://127.0.0.1:1', hubAddress: '0x3333333333333333333333333333333333333333',
      operationalKeys: [AUTHOR_WALLET.privateKey] },
  } });
  await edge.whenRfc64CatalogResponsibilitiesIdleV1();
  let held = Promise.resolve();
  let release = () => {};
  const batch = vi.spyOn(edge as any, 'createRfc64CatalogAuthorityRefreshRequestsV1').mockImplementation(async (...args: unknown[]) => {
    await held;
    return new Map((args[0] as readonly string[]).map((id) => [id, { kind: 'auto' }]));
  });
  vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(explicitAccessPolicy);
  // The accepted authority is loaded by the test itself, when it wants it.
  vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh').mockImplementation(() => {});
  vi.spyOn(edge, 'resolveContextGraphReadAuthority').mockResolvedValue({
    outcome: 'allowed', grantScope: 'public', source: 'registered-chain', reason: 'chain-public',
    metadataBootstrap: 'eligible',
  });
  return {
    edge,
    /** The batch has taken the graph off the queue and is waiting for the index. */
    batchRunning: () => vi.waitFor(() => expect(batch).toHaveBeenCalled()),
    holdBatch() { held = new Promise<void>((resolve) => { release = resolve; }); },
    async decide() { release(); await edge.whenRfc64CatalogResponsibilitiesIdleV1(); },
  };
}

const write = (edge: DKGAgent, row: Record<string, unknown>) =>
  edge.setContextGraphSubscription(CG, row as typeof SAVED, { persist: false });

describe('shared memory before the first follow decision since the start', () => {
  it('is pending while the decision is on its way, and gives the rows once it is made', async () => {
    const { edge, holdBatch, batchRunning, decide } = await startEdge('first-decision-yes', 'public');
    holdBatch();
    write(edge, SAVED);
    expect(edge.resolveAcceptedRfc64SharedMemoryAuthorityV1(CG)).toBe('denied');
    // A decision made for the inactive row says nothing about the restored graph.
    await edge.reconcileRfc64CatalogResponsibilityV1(CG);
    write(edge, { ...SAVED, subscribed: true });

    // Queued, then running.
    expect(edge.resolveAcceptedRfc64SharedMemoryAuthorityV1(CG)).toBe('pending');
    await batchRunning();
    expect(edge.resolveAcceptedRfc64SharedMemoryAuthorityV1(CG)).toBe('pending');
    await expect(edge.query(COUNT, VIEW)).rejects.toMatchObject(WAIT);
    await expect(edge.query(COUNT, { ...VIEW, accessDenied: 'error' })).rejects.toMatchObject(WAIT);
    await expect(edge.canUseSharedMemoryForContextGraph(CG)).resolves.toBe(false);

    await decide();
    expect(edge.readRfc64CatalogResponsibilityV1(CG).responsibilityReason).toBe('edge-subscription');
    expect(edge.resolveAcceptedRfc64SharedMemoryAuthorityV1(CG)).toBe('pending');

    await edge.reconcileRfc64CatalogAccessAuthorityV1(CG);
    await edge.store.insert([{ subject: 'urn:a', predicate: 'urn:p', object: '"1"',
      graph: `${contextGraphDataGraphUri(CG)}/_shared_memory` }]);
    expect(await edge.query(COUNT, VIEW)).toMatchObject(count(1));
  });

  it('stays empty for a graph decided once as not followed, also while it is decided again', async () => {
    // No access policy is known for the graph, so the node does not follow it.
    const { edge, holdBatch, decide } = await startEdge('first-decision-no', null);
    const unregistered = { ...SAVED, onChainId: undefined, onChainHash: undefined, subscribed: true };
    holdBatch();
    write(edge, unregistered);
    await decide();
    expect(edge.readRfc64CatalogResponsibilityV1(CG).responsible).toBe(false);

    holdBatch();
    expect(edge.scheduleRfc64CatalogResponsibilityReconciliationV1(CG)).toBe(true);
    expect(edge.resolveAcceptedRfc64SharedMemoryAuthorityV1(CG)).toBe('denied');
    expect(await edge.query(COUNT, VIEW)).toMatchObject(count(0));
    await decide();
  });

  it('is not pending for a graph the node stops wanting before the decision', async () => {
    const { edge, holdBatch, batchRunning, decide } = await startEdge('first-decision-withdrawn', 'public');
    holdBatch();
    write(edge, { ...SAVED, subscribed: true });
    await batchRunning();
    expect(edge.resolveAcceptedRfc64SharedMemoryAuthorityV1(CG)).toBe('pending');
    write(edge, SAVED);
    expect(edge.resolveAcceptedRfc64SharedMemoryAuthorityV1(CG)).toBe('denied');
    await decide();
  });
});
