// SPDX-License-Identifier: Apache-2.0

/**
 * A start picks up a limited number of saved graphs, and none whose access it
 * could not read. Until such a graph is picked up, its shared memory is on the
 * disk but the node does not follow it yet: a query of a public one says "ask
 * again" instead of answering empty.
 */
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { computeNetworkId, contextGraphDataGraphUri } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CONTEXT_GRAPH_DORMANCY_REASONS,
  isSavedContextGraphStillLoading,
} from '../src/context-graph-subscription-dormancy.js';
import type { ContextGraphSubscriptionRecord, DKGAgent } from '../src/index.js';
import {
  createRfc64RolloutAgentHarness,
  RFC64_ROLLOUT_AUTHOR as AUTHOR,
} from './_helpers/rfc64-rollout-agent-harness.js';

const FIRST = `${AUTHOR}/a-picked-up`;
const WAITS = `${AUTHOR}/b-waits`;
const MEMBER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const STRANGER = '0xcccccccccccccccccccccccccccccccccccccccc';
const COUNT = 'SELECT (COUNT(*) AS ?n) WHERE { ?s <urn:p> ?o }';
const count = (n: number) => ({ bindings: [{ n: `"${n}"^^<http://www.w3.org/2001/XMLSchema#integer>` }] });
const WAIT = { code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true,
  source: 'registered-chain', reason: 'shared-memory-catalog-authority-pending' };
const hashOf = (id: string) => ethers.keccak256(ethers.toUtf8Bytes(id)).toLowerCase();
const view = (contextGraphId: string, callerAgentAddress?: string) =>
  ({ contextGraphId, view: 'shared-working-memory' as const, callerAgentAddress });

const { startAgent, cleanup } = createRfc64RolloutAgentHarness();
afterEach(async () => { vi.restoreAllMocks(); await cleanup(); });

interface StartOptions {
  accessPolicy?: 0 | 1;
  /** Saved rows that are picked up before the one under test. */
  ahead?: readonly string[];
  cap?: number;
  savedWithoutOnChainId?: boolean;
  rehydrationEnabled?: boolean;
  beforeStart?: (edge: DKGAgent, chain: MockChainAdapter) => void;
}

/** Start an edge over saved graphs, with one statement in the shared memory of the last one. */
async function restart(name: string, options: StartOptions = {}) {
  const chain = new MockChainAdapter('mock:31337', undefined, { initialContextGraphId: 1n });
  const rows = new Map<string, ContextGraphSubscriptionRecord>();
  for (const id of [...options.ahead ?? [], WAITS]) {
    // The rows ahead are public, so that they are picked up and fill the limit.
    const accessPolicy = id === WAITS ? options.accessPolicy ?? 0 : 0;
    const { contextGraphId } = await chain.createOnChainContextGraph({
      accessPolicy, publishPolicy: 1, nameHash: hashOf(id),
      ...(accessPolicy === 1 ? { participantAgents: [MEMBER] } : {}),
    });
    // Not synced, so a picked-up row keeps its place and no waiting row moves up.
    rows.set(id, { id, subscribed: true, synced: false, syncScoped: true,
      ...(options.savedWithoutOnChainId ? {} : { onChainId: contextGraphId.toString(), onChainHash: hashOf(id) }) });
  }
  const edge = await startAgent({
    name,
    beforeStart: (agent) => options.beforeStart?.(agent, chain),
    config: {
      chainAdapter: chain,
      networkIdentity: { networkId: await computeNetworkId(), chainId: 'mock:31337' },
      maxRehydratedContextGraphSubscriptions: options.cap ?? 1,
      contextGraphSubscriptionRehydrationEnabled: options.rehydrationEnabled ?? true,
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()].map((row) => ({ ...row })),
        save: async (row) => { rows.set(row.id, { ...row }); },
        delete: async (id) => { rows.delete(id); },
      },
    },
  });
  await edge.store.insert([
    { subject: 'urn:a', predicate: 'urn:p', object: '"shared"', graph: `${contextGraphDataGraphUri(WAITS)}/_shared_memory` },
    { subject: 'urn:b', predicate: 'urn:p', object: '"verified"', graph: contextGraphDataGraphUri(WAITS) },
  ]);
  const reasons = () => edge.getContextGraphSubscriptionRehydrationStatus()!.dormantReasons;
  return { edge, reasons };
}

describe('shared memory of a saved graph that the start left waiting', () => {
  it('says to ask again for a graph beyond the limit', async () => {
    const { edge, reasons } = await restart('waiting-cap', { ahead: [FIRST] });
    expect(reasons().activationCap).toEqual([WAITS]);

    for (const caller of [STRANGER, undefined]) {
      await expect(edge.query(COUNT, view(WAITS, caller))).rejects.toMatchObject(WAIT);
      await expect(edge.query(COUNT, { ...view(WAITS, caller), accessDenied: 'error' })).rejects.toMatchObject(WAIT);
    }
    await expect(edge.canUseSharedMemoryForContextGraph(WAITS)).resolves.toBe(false);
    // The counts of the sub-graph list leave out the shared part only.
    const counted = (await edge.readContextGraphNamedGraphStats(WAITS)).map(({ graph }) => graph);
    expect(counted).toEqual([contextGraphDataGraphUri(WAITS)]);
  });

  it('says to ask again for a graph whose name lookup failed at the start', async () => {
    let lookupFails = true;
    const { edge, reasons } = await restart('waiting-lookup', {
      savedWithoutOnChainId: true,
      beforeStart: (agent, chain) => {
        const resolve = chain.resolveContextGraphIdByNameHash.bind(chain);
        vi.spyOn(chain, 'resolveContextGraphIdByNameHash').mockImplementation(async (...args) => {
          if (lookupFails) throw new Error('endpoint down');
          return resolve(...args);
        });
        // The quick retry after a start stays away: the row waits for the next regular one.
        vi.spyOn(agent, 'retryPersistedSubscriptionNameBindings').mockImplementation(() => {});
      },
    });
    expect(reasons().authorityUnavailable).toEqual([WAITS]);
    lookupFails = false;

    await expect(edge.query(COUNT, view(WAITS, STRANGER))).rejects.toMatchObject(WAIT);
  });

  it('answers as before for a private graph, whoever asks', async () => {
    const { edge, reasons } = await restart('waiting-private', { accessPolicy: 1, ahead: [FIRST] });
    expect(reasons().activationCap).toEqual([WAITS]);

    for (const caller of [STRANGER, MEMBER, undefined]) {
      await expect(edge.query(COUNT, view(WAITS, caller))).resolves.toMatchObject(count(0));
    }
    // The same answer as for a graph that does not exist.
    await expect(edge.query(COUNT, view(`${AUTHOR}/no-such-graph`, STRANGER))).resolves.toMatchObject(count(0));
  });

  it('answers as before for a graph the node was told to leave', async () => {
    const { edge, reasons } = await restart('waiting-left', { ahead: [FIRST] });
    edge.unsubscribeFromContextGraph(WAITS);
    await vi.waitFor(() => expect(reasons().activationCap).toEqual([]));

    await expect(edge.query(COUNT, view(WAITS, STRANGER))).resolves.toMatchObject(count(0));
  });

  it('answers as before while saved graphs are not picked up at all', async () => {
    const { edge, reasons } = await restart('waiting-disabled', { rehydrationEnabled: false });
    expect(reasons().rehydrationDisabled).toEqual([WAITS]);

    await expect(edge.query(COUNT, view(WAITS, STRANGER))).resolves.toMatchObject(count(0));
  });

  it('counts only the two waits that end by themselves', () => {
    const reasons = [undefined, ...CONTEXT_GRAPH_DORMANCY_REASONS];
    expect(reasons.filter(isSavedContextGraphStillLoading)).toEqual(['activationCap', 'authorityUnavailable']);
  });
});
