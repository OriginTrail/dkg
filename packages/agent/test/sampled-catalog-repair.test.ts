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
import { parseAndFilterNQuads } from '../src/sync-verify-worker-impl.js';

interface Internals {
  chain: MockChainAdapter;
  messenger: unknown;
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
const catalog = generatedPrivateCatalogFloorQuads('0xowner/private-graph', catalogGraph);
/** The same graph published under its on-chain id: other statements, another root. */
const numberCatalog = generatedPrivateCatalogFloorQuads(String(cgId), catalogGraph);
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
function proverFor(store: TripleStore, challengeRoot = root) {
  const submitProof = vi.fn(async () => ({ hash: '0xproof', blockNumber: 1001, success: true }));
  const chain = {
    getActiveProofPeriodStatus: async () => ({ activeProofPeriodStartBlock: 1000n, proofingPeriodDurationInBlocks: 50n, isValid: true }),
    getNodeChallenge: async () => null,
    getKAContextGraphId: async () => cgId,
    createChallenge: async () => ({ contextGraphId: cgId, hash: '0xchallenge', blockNumber: 1000, success: true, challenge: {
      knowledgeAssetId: kaId, chunkId: 0n, knowledgeAssetStorageContract: '0x0', epoch: 1n, activeProofPeriodStartBlock: 1000n,
      proofingPeriodDurationInBlocks: 50n, solved: false, isCurated: true, challengeRoot, challengeLeafCount: BigInt(catalog.length),
    } }),
    submitProof,
  };
  return { submitProof, prover: new RandomSamplingProver({ chain: chain as never, store, identityId: 42n }) };
}

describe('a Core without the fitting catalog of a private graph', () => {
  it.each([
    ['no catalog', [], 'kc-not-synced'],
    ['an older catalog', olderCatalog, 'data-corrupted'],
    ['the catalog under another name of the graph', numberCatalog, 'data-corrupted'],
  ] as const)('that holds %s gets it from another Core and proves the asset', async (_name, before, missKind) => {
    const kept = before === numberCatalog ? numberCatalog : [];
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
    // The stamp is not part of what the root covers, so it is not kept. A catalog under another name is.
    expect(await held(agent.store)).toEqual(lines([...kept, ...catalog]));
    // After a mismatch the prover sits out three ticks.
    let outcome = await prover.tick();
    for (let tick = 0; tick < 3 && outcome.kind !== 'submitted'; tick += 1) outcome = await prover.tick();
    expect(outcome).toMatchObject({ kind: 'submitted', kaId, cgId });
    if (kept.length > 0) {
      const other = proverFor(agent.store, computeCatalogRoot(numberCatalog).root);
      expect(await other.prover.tick(), 'the asset published under the other name').toMatchObject({ kind: 'submitted' });
      await other.prover.close();
    }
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
    const writes = (['insert', 'dropGraph', 'replaceGraph'] as const).map((method) => vi.spyOn(agent.store, method));
    sees(missed);
    await turn();
    expect(asked()).toEqual(['core1']);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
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

  it('asks nobody when it holds the catalog under both names of the graph', async () => {
    const { agent, sees, turn, ask, readRoot } = await startCore({ core: () => ({ quads: catalog, completed: true }) });
    await agent.store.insert([...numberCatalog, ...catalog]);
    for (const quads of [catalog, numberCatalog]) {
      const { prover } = proverFor(agent.store, computeCatalogRoot(quads).root);
      expect(await prover.tick()).toMatchObject({ kind: 'submitted' });
      await prover.close();
    }
    sees(missed);
    await turn();
    expect(readRoot).toHaveBeenCalledOnce();
    expect(ask).not.toHaveBeenCalled();
  });

  it.each(['catalog', 'root'] as const)('writes nothing when a publish changed the %s while it asked', async (changed) => {
    const newer = [...olderCatalog.slice(0, -1), { ...olderCatalog.at(-1)!, object: 'urn:newer-publisher' }];
    const { agent, sees, turn, ask, readRoot } = await startCore({ core: () => ({ quads: catalog, completed: true }) });
    await agent.store.insert(olderCatalog);
    ask.mockImplementationOnce((async () => {
      if (changed === 'root') readRoot.mockResolvedValue(computeCatalogRoot(newer).root);
      else await agent.store.replaceGraph!(catalogGraph, newer);
      return { quads: catalog, completed: true };
    }) as never);
    sees(missed);
    await turn();
    expect(ask).toHaveBeenCalledOnce();
    expect(await held(agent.store)).toEqual(lines(changed === 'root' ? olderCatalog : newer));
    // That was no miss, so the next turn looks again without a pause.
    if (changed === 'root') readRoot.mockResolvedValue(root);
    await turn();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(await held(agent.store)).toEqual(lines(catalog));
  });

  it.each([
    ['a predicate that no catalog has', [...catalog, { subject, predicate: 'urn:other', object: '"text"', graph: catalogGraph }]],
    ['another type', [...catalog, { subject, predicate: DKG_ONTOLOGY.RDF_TYPE, object: 'urn:Other', graph: catalogGraph }]],
    ['another subject', catalog.map((quad) => ({ ...quad, subject: 'urn:other' }))],
  ])('does not store %s, even with the root on the chain', async (_name, quads) => {
    const { agent, sees, turn, asked, readRoot } = await startCore({ core1: () => ({ quads, completed: true }), core2: () => ({ quads, completed: true }) });
    readRoot.mockResolvedValue(computeCatalogRoot(quads).root);
    sees(missed);
    await turn();
    expect(asked()).toEqual(['core1', 'core2']);
    expect(await held(agent.store)).toEqual([]);
  });

  it('refuses an answer that is too long for a catalog', async () => {
    const filler = (count: number, length: number): Quad[] => Array.from({ length: count }, (_, index) => (
      { subject: 'urn:filler', predicate: 'urn:p', object: `"${index} ${'x'.repeat(length)}"`, graph: catalogGraph }));
    const extras: Record<string, Quad[]> = { many: filler(600, 1), long: filler(3, 400_000), right: filler(3, 1) };
    const { agent, internals, sees, turn, ask } = await startCore({ many: vi.fn(), long: vi.fn(), right: vi.fn() } as never);
    // The real page fetch, with these bytes from the peers.
    ask.mockRestore();
    const sent: string[] = [];
    internals.messenger = { sendToPeer: async (peerId: string, _protocol: string, request: Uint8Array) => {
      // The catalog is asked for in the plain form: graph|offset|limit|catalog.
      const [, offset, limit] = new TextDecoder().decode(request).split('|').map(Number) as [number, number, number];
      sent.push(peerId);
      const term = (value: string) => value.startsWith('"') ? value : `<${value}>`;
      return new TextEncoder().encode([...catalog, ...extras[peerId]!].slice(offset, offset + limit)
        .map((quad) => `<${quad.subject}> <${quad.predicate}> ${term(quad.object)} <${quad.graph}> .`).join('\n'));
    } };
    vi.spyOn(agent, 'getOrCreateSyncVerifyWorker').mockReturnValue({
      parseAndFilter: async (...args: Parameters<typeof parseAndFilterNQuads>) => parseAndFilterNQuads(...args),
    } as never);
    const warned = vi.spyOn((agent as unknown as { log: { warn(ctx: unknown, message: string): void } }).log, 'warn');
    sees(missed);
    await turn();
    expect([...new Set(sent)]).toEqual(['long', 'many', 'right']);
    const refusals = warned.mock.calls.map(([, message]) => message).filter((message) => message.includes('exceeds limit'));
    expect(refusals).toEqual([expect.stringContaining('heap-bytes accumulation'), expect.stringContaining('quads accumulation')]);
    // The same way of asking gets the answer of the right length.
    expect(await held(agent.store)).toEqual(lines(catalog));
  });

  it('pauses one root without holding back another asset of the graph', async () => {
    const otherAsset = 8n;
    const { agent, sees, turn, ask, readRoot } = await startCore({ core: () => ({ quads: catalog, completed: true }) });
    const nobodysRoot = computeCatalogRoot(olderCatalog).root;
    readRoot.mockImplementation(async (asset) => asset === kaId ? nobodysRoot : root);
    sees(missed);
    await turn();
    await turn();
    expect(ask, 'the first root waits').toHaveBeenCalledOnce();
    sees({ ...missed, kaId: otherAsset });
    await turn();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(await held(agent.store)).toEqual(lines(catalog));
    sees(missed);
    await turn();
    expect(ask, 'the first root still waits').toHaveBeenCalledTimes(2);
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

  it.each([
    ['a public asset', () => Promise.resolve(new Uint8Array(32)), [1, 2, 4, 8, 10, 10]],
    ['an asset whose root is paused', () => Promise.resolve(root), [1, 2, 4]],
    ['an asset whose root can\'t be read', () => Promise.reject(new Error('no endpoint answers')), [1, 2, 4, 8, 10, 10]],
  ])('reads the root of %s again only after a pause', async (_name, answer, pauses) => {
    const { internals, sees, turn, readRoot, ask } = await startCore({ core: () => ({ quads: [], completed: true }) });
    const warned = vi.spyOn((internals as unknown as { log: { warn(ctx: unknown, message: string): void } }).log, 'warn');
    readRoot.mockImplementation(answer);
    sees(missed);
    let now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now });
    await turn();
    expect(readRoot).toHaveBeenCalledTimes(1);
    for (const [index, pause] of pauses.entries()) {
      vi.setSystemTime(now + pause * MINUTE - 1);
      await turn();
      expect(readRoot, `before the end of ${pause} minutes`).toHaveBeenCalledTimes(index + 1);
      now += pause * MINUTE;
      vi.setSystemTime(now);
      await turn();
      expect(readRoot, `after ${pause} minutes`).toHaveBeenCalledTimes(index + 2);
    }
    // Another asset is looked at right away.
    sees({ ...missed, kaId: 8n });
    await turn();
    expect(readRoot).toHaveBeenLastCalledWith(8n);
    // The graph may be a public one, so the log doesn't call it private.
    for (const [, message] of warned.mock.calls) expect(message).not.toContain('private');
    expect(ask.mock.calls.length > 0).toBe(_name === 'an asset whose root is paused');
  });

  it('notices within ten minutes that the root changed while the former one is paused', async () => {
    const { agent, sees, turn, readRoot, ask } = await startCore({ core: () => ({ quads: catalog, completed: true }) });
    readRoot.mockResolvedValue(computeCatalogRoot(olderCatalog).root);
    sees(missed);
    let now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now });
    await turn();
    for (const pause of [1, 2, 4, 8, 16]) {
      now += pause * MINUTE;
      vi.setSystemTime(now);
      await turn();
    }
    expect(ask).toHaveBeenCalledTimes(6);
    // The former root now waits for 32 minutes.
    readRoot.mockResolvedValue(root);
    vi.setSystemTime(now + 10 * MINUTE);
    await turn();
    expect(ask).toHaveBeenCalledTimes(7);
    expect(await held(agent.store)).toEqual(lines(catalog));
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
