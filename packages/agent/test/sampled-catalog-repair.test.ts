/**
 * #4505 — a Core that was off when a private graph's asset was published gets
 * the graph's public catalog from another Core and proves the asset. The turns
 * run through the agent's VM reconcile timer callback; the proofs through the
 * real prover over the agent's store. Only the chain and the peers are stand-ins.
 */
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  DKG_ONTOLOGY, PROTOCOL_STORAGE_ACK, computeCatalogRoot, contextGraphCatalogUri, contextGraphDataUri,
} from '@origintrail-official/dkg-core';
import { generatedPrivateCatalogFloorQuads } from '@origintrail-official/dkg-publisher';
import { RandomSamplingProver, type TickOutcome } from '@origintrail-official/dkg-random-sampling';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentWorkLifetime } from '../src/agent-work-lifetime.js';
import { VmReconcileSchedulingRuntime } from '../src/chain-reconciler.js';
import { DKGAgent } from '../src/index.js';
import type { PeerCapabilityRegistry } from '../src/p2p/peer-capability.js';
import { RandomSamplingRuntime } from '../src/random-sampling-runtime.js';

interface Internals {
  chain: MockChainAdapter;
  node: unknown;
  peerCapabilityRegistry: PeerCapabilityRegistry;
  randomSamplingRuntime: RandomSamplingRuntime | null;
  vmReconcileScheduling: VmReconcileSchedulingRuntime<boolean>;
  workLifetime: AgentWorkLifetime;
  openVmReconcileRotationState(): void;
  scheduleVmReconcileSweep(): void;
}
type Answer = { quads: Quad[]; completed: boolean };

const cgId = 3n;
const kaId = 7n;
const missed: TickOutcome = { kind: 'kc-not-synced', kaId, cgId };
const MINUTE = 60_000;
const catalogGraph = contextGraphCatalogUri(String(cgId));
const catalog = generatedPrivateCatalogFloorQuads('0xowner/private-graph').map((quad) => ({ ...quad, graph: catalogGraph }));
const subject = contextGraphDataUri('0xowner/private-graph');
/** What the graph's catalog could look like with an earlier kind of publish. */
const olderCatalog = [...catalog, { subject, predicate: DKG_ONTOLOGY.DCT_PUBLISHER, object: 'urn:earlier-publisher', graph: catalogGraph }];
const root = computeCatalogRoot(catalog).root;

const started: { agent: DKGAgent; runtime: VmReconcileSchedulingRuntime<boolean> }[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const { agent, runtime } of started.splice(0)) {
    await runtime.close();
    await agent.stop();
  }
  vi.restoreAllMocks();
});

async function startCore(peers: Record<string, () => Answer>, edges: string[] = []) {
  const agent = await DKGAgent.create({ name: 'AbsentCore', chainAdapter: new MockChainAdapter() });
  const internals = agent as unknown as Internals;
  const connected = [...Object.keys(peers), ...edges];
  internals.node = { peerId: 'self', libp2p: {
    getPeers: () => [], getConnections: () => connected.map((peerId) => ({ remotePeer: { toString: () => peerId } })),
  } };
  internals.workLifetime.open();
  internals.openVmReconcileRotationState();
  internals.vmReconcileScheduling = new VmReconcileSchedulingRuntime(async () => true, () => undefined, { concurrency: 1, maxPending: 8 });
  started.push({ agent, runtime: internals.vmReconcileScheduling });
  for (const core of Object.keys(peers)) {
    internals.peerCapabilityRegistry.observe(core, { source: 'identify-snapshot', protocols: [PROTOCOL_STORAGE_ACK] });
  }
  vi.spyOn(agent, 'ensurePeerAdmittedForRecovery').mockResolvedValue(true);
  vi.spyOn(agent, 'waitForSyncProtocol').mockResolvedValue(true);
  const readRoot = vi.spyOn(internals.chain, 'getCatalogRoot').mockResolvedValue(root);
  const ask = vi.spyOn(agent, 'fetchSyncPages').mockImplementation((async (_ctx: unknown, peerId: string) => peers[peerId]!()) as never);
  const sees = (outcome: TickOutcome) => vi.spyOn(agent, 'getRandomSamplingStatus')
    .mockReturnValue({ loop: { lastOutcome: outcome } } as never);
  return {
    agent, internals, readRoot, ask, sees,
    asked: () => ask.mock.calls.map(([, peerId]) => peerId),
    turn: async () => {
      internals.scheduleVmReconcileSweep();
      await internals.workLifetime.drain();
    },
  };
}

async function held(store: TripleStore): Promise<string[]> {
  const result = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${catalogGraph}> { ?s ?p ?o } }`);
  return lines(result.type === 'quads' ? result.quads : []);
}
const lines = (quads: readonly Quad[]) => quads.map((quad) => `${quad.subject} ${quad.predicate} ${quad.object}`).sort();

/** The real prover; the chain draws this asset in every tick, with the root it committed. */
function proverFor(store: TripleStore) {
  const submitProof = vi.fn(async () => ({ hash: '0xproof', blockNumber: 1001, success: true }));
  const chain = {
    getActiveProofPeriodStatus: async () => ({ activeProofPeriodStartBlock: 1000n, proofingPeriodDurationInBlocks: 50n, isValid: true }),
    getNodeChallenge: async () => null,
    getKAContextGraphId: async () => cgId,
    createChallenge: async () => ({ contextGraphId: cgId, hash: '0xchallenge', blockNumber: 1000, success: true, challenge: {
      knowledgeAssetId: kaId, chunkId: 0n, knowledgeAssetStorageContract: '0x0', epoch: 1n, activeProofPeriodStartBlock: 1000n,
      proofingPeriodDurationInBlocks: 50n, solved: false, isCurated: true, challengeRoot: root, challengeLeafCount: BigInt(catalog.length),
    } }),
    submitProof,
  };
  return { submitProof, prover: new RandomSamplingProver({ chain: chain as never, store, identityId: 42n }) };
}

describe('a Core without the fitting catalog of a private graph', () => {
  it.each([
    ['no catalog', [], 'kc-not-synced'],
    ['an older catalog', olderCatalog, 'data-corrupted'],
    ['a catalog under another name of the graph beside the right one',
      [...catalog, ...generatedPrivateCatalogFloorQuads('3').map((quad) => ({ ...quad, graph: catalogGraph }))], 'data-corrupted'],
  ] as const)('that holds %s gets it from another Core and proves the asset', async (_name, before, missKind) => {
    const stamp = { subject, predicate: DKG_ONTOLOGY.DKG_COMMITTED_ROOT, object: `"0x${'ab'.repeat(32)}"`, graph: catalogGraph };
    const { agent, sees, turn, ask } = await startCore({ core: () => ({ quads: [...catalog, stamp], completed: true }) });
    if (before.length > 0) await agent.store.insert([...before]);
    const { prover, submitProof } = proverFor(agent.store);

    const miss = await prover.tick();
    expect(miss).toMatchObject({ kind: missKind, kaId, cgId });
    sees(miss);
    await turn();

    expect(ask).toHaveBeenCalledOnce();
    expect(ask.mock.calls[0]!.slice(1, 6)).toEqual(['core', '3', false, 'catalog', catalogGraph]);
    // The stamp is not part of what the root covers, so it is not kept.
    expect(await held(agent.store)).toEqual(lines(catalog));
    // After a mismatch the prover sits out three ticks.
    let outcome = await prover.tick();
    for (let tick = 0; tick < 3 && outcome.kind !== 'submitted'; tick += 1) outcome = await prover.tick();
    expect(outcome).toMatchObject({ kind: 'submitted', kaId, cgId });
    expect(submitProof).toHaveBeenCalledOnce();

    // The last outcome still says "missed" until the next tick: the catalog is there, so nobody is asked again.
    await turn();
    expect(ask).toHaveBeenCalledOnce();
    await prover.close();
  });

  it.each([
    ['another catalog', { quads: olderCatalog, completed: true }],
    ['a catalog with a statement missing', { quads: catalog.slice(1), completed: true }],
    ['an answer that broke off', { quads: catalog, completed: false }],
    ['the statements in another graph', { quads: catalog.map((quad) => ({ ...quad, graph: `${subject}/_meta` })), completed: true }],
    ['nothing', { quads: [], completed: true }],
  ])('stores nothing when a Core answers with %s, and asks the next one', async (_name, wrong) => {
    const before = [{ ...olderCatalog.at(-1)! }];
    const { agent, sees, turn, asked } = await startCore({ core1: () => wrong });
    await agent.store.insert(before);
    const drop = vi.spyOn(agent.store, 'dropGraph');
    const insert = vi.spyOn(agent.store, 'insert');
    sees(missed);
    await turn();
    expect(asked()).toEqual(['core1']);
    expect(drop).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(await held(agent.store)).toEqual(lines(before));

    // The same wrong answer first, then a Core with the right one.
    const second = await startCore({
      core1: () => wrong, core2: () => { throw new Error('connection lost'); }, core3: () => ({ quads: catalog, completed: true }),
    });
    second.sees(missed);
    await second.turn();
    expect(second.asked()).toEqual(['core1', 'core2', 'core3']);
    expect(await held(second.agent.store)).toEqual(lines(catalog));
  });

  it('pauses twice as long after each turn without an answer, up to an hour, and goes on with the next Cores', async () => {
    const nothing = () => ({ quads: [], completed: true });
    const { sees, turn, ask, asked } = await startCore({ core1: nothing, core2: nothing, core3: nothing, core4: nothing }, ['edge']);
    sees(missed);
    let now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now });
    await turn();
    expect(asked()).toEqual(['core1', 'core2', 'core3']);
    for (const pause of [1, 2, 4, 8, 16, 32, 60, 60]) {
      ask.mockClear();
      vi.setSystemTime(now + pause * MINUTE - 1);
      await turn();
      expect(ask, `before the end of ${pause} minutes`).not.toHaveBeenCalled();
      now += pause * MINUTE;
      vi.setSystemTime(now);
      await turn();
      expect(ask, `after ${pause} minutes`).toHaveBeenCalledTimes(3);
      if (pause === 1) expect(asked()).toContain('core4');
      expect(asked()).not.toContain('edge');
    }
  });

  it('asks one question at a time, however often the timer fires', async () => {
    let answer!: (value: Answer) => void;
    const { internals, sees, ask, agent } = await startCore({ core: () => ({ quads: [], completed: true }) });
    ask.mockImplementation((() => new Promise<Answer>((resolve) => { answer = resolve; })) as never);
    sees(missed);
    internals.scheduleVmReconcileSweep();
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
    internals.scheduleVmReconcileSweep();
    internals.scheduleVmReconcileSweep();
    answer({ quads: catalog, completed: true });
    await internals.workLifetime.drain();
    expect(ask).toHaveBeenCalledOnce();
    expect(await held(agent.store)).toEqual(lines(catalog));
  });

  it('asks nobody about a public asset, or after a proof that went through', async () => {
    const { sees, turn, ask, readRoot } = await startCore({ core: () => ({ quads: catalog, completed: true }) });
    sees({ kind: 'submitted', txHash: '0xproof', kaId, cgId, chunkId: 0n });
    await turn();
    expect(readRoot).not.toHaveBeenCalled();
    sees(missed);
    readRoot.mockResolvedValue(new Uint8Array(32));
    await turn();
    expect(readRoot).toHaveBeenCalledOnce();
    expect(ask).not.toHaveBeenCalled();
  });

  it('asks nobody on an Edge, which proves nothing', async () => {
    const { internals, sees, turn, ask, readRoot } = await startCore({ core: () => ({ quads: catalog, completed: true }) });
    const edge = new RandomSamplingRuntime({
      role: 'edge', resolveEligibility: async () => ({ kind: 'unavailable', identityId: 0n, reason: 'edge_node' }),
      createHandle: async () => { throw new Error('an Edge has no prover'); },
      log: { info: () => undefined, warn: () => undefined }, shutdownTimeoutMs: () => 1_000,
    });
    await edge.start();
    internals.randomSamplingRuntime = edge;
    await turn();
    expect(readRoot).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    // The same node with a missed proof does ask, so the two checks above would have seen a question.
    sees(missed);
    await turn();
    expect(ask).toHaveBeenCalledOnce();
  });
});
