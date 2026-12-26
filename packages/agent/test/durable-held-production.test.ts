import { LOCAL_TRUSTED_KA_CONTROLS_GRAPH } from '@origintrail-official/dkg-storage';
import { replaceLocallyTrustedKnowledgeAssetControlEnvelope } from '@origintrail-official/dkg-publisher';
import { afterEach, expect, it, vi } from 'vitest';
import { createOperationContext, syncProgressUsage } from '@origintrail-official/dkg-core';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/index.js';
import { AgentConfigOwner, type SyncScopeChange } from '../src/agent-config-owner.js';
import type { AgentGraphOwnedRecoveryRequest } from '../src/durable-recovery-owned-round.js';
import type { ResolvedDKGAgentConfig } from '../src/dkg-agent-types.js';
import * as contentVerifier from '../src/exact-graph-content-verifier.js';
import { classifyDurableProgress, createIncompleteDurableSyncResult } from '../src/sync/durable-progress.js';
import type { DurableRecoveryProgress } from '../src/sync/durable-recovery-progress.js';
import type { DurableRecoveryRoundDecision } from '../src/sync/durable-recovery-round.js';
import { DurableRecoveryRunner } from '../src/sync/durable-recovery-runner.js';
import { DurableRecoveryTurns } from '../src/sync/durable-recovery-turns.js';
import type { DurableSyncAdmissionBoundary } from '../src/sync/requester/admission-boundary.js';
import { getSyncCheckpointKey } from '../src/sync/checkpoint/state.js';
import { continueContextGraphSubscriptionLine } from '../src/context-graph-subscription-policy.js';
import { CG, PEER, createHeldProductionHarness, stopHeldProductionAgents } from './_helpers/durable-held-production.js';
import { manualClock } from './_helpers/manual-clock.js';

afterEach(async () => { await stopHeldProductionAgents(); vi.restoreAllMocks(); });

it('verifies unchanged held content once and skips payload reconciliation without an SWM head', async () => {
  const h = await createHeldProductionHarness();
  const verify = vi.spyOn(contentVerifier, 'verifyExactGraphContent');
  const query = vi.spyOn(h.internal.store, 'query');
  syncProgressUsage.reset();
  const recovered = await h.run();
  expect(recovered.outcome).toBe('terminal');
  expect(syncProgressUsage.take()).toMatchObject({ graphsReached: 0, assetsStored: 0 });
  expect(h.agent.countRecoveringContextGraphs()).toBe(0);
  expect(recovered.result.verifiedHeldAssets).toBe(1);
  expect(verify).toHaveBeenCalledOnce();
  expect(query.mock.calls.some(([, options]) =>
    (options as { source?: string })?.source === 'agent.durableSync.finalizedSwmTwin.readGraph')).toBe(false);
  expect(h.dataRequests()).toBe(0);
}, 15_000);

it.each(['missing', 'wrong'])('repairs a %s named-subgraph route before reporting held readiness', async fault => {
  const h = await createHeldProductionHarness();
  vi.spyOn(h.chain, 'getContextGraphAccessPolicy').mockResolvedValue(0);
  vi.spyOn(h.chain, 'isContextGraphActiveOnChain').mockResolvedValue(true);
  const ns = 'http://dkg.io/ontology/', metaGraph = h.meta[0]!.graph;
  await h.internal.store.deleteByPattern({ graph: metaGraph, subject: h.ual, predicate: ns + 'authenticatedSubGraphName' });
  await h.internal.store.deleteByPattern({ graph: metaGraph,
    predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: ns + 'SubGraph' });
  if (fault === 'wrong') await h.internal.store.insert([{ graph: metaGraph, subject: h.ual,
    predicate: ns + 'authenticatedSubGraphName', object: '"other"' }]);
  const query = () => h.agent.query('SELECT ?value WHERE { GRAPH ?g { <urn:held:subject> <urn:held:value> ?value } }',
    { contextGraphId: CG, view: 'verifiable-memory' });
  expect((await query()).bindings).toEqual([]);
  h.fetchMissingData();
  const recovered = await h.run();
  expect(recovered.outcome).toBe('terminal');
  expect(recovered.result.verifiedHeldAssets ?? 0).toBe(0);
  expect(h.dataRequests()).toBeGreaterThan(0);
  expect((await query()).bindings).toEqual([{ value: '"held"' }]);
  const dataRequests = h.dataRequests();
  const held = await h.run();
  expect(held.outcome).toBe('terminal');
  expect(held.result.verifiedHeldAssets).toBe(1);
  expect(h.dataRequests()).toBe(dataRequests);
  expect((await query()).bindings).toEqual([{ value: '"held"' }]);
}, 15_000);

it('preserves a held META write during cancellation without publishing terminal readiness', async () => {
  const h = await createHeldProductionHarness();
  const controller = new AbortController();
  const ns = 'http://dkg.io/ontology/', subject = 'urn:held:cancelled-lifecycle', graph = h.meta[0]!.graph;
  const row = (predicate: string, object: string) => ({ subject, predicate: ns + predicate, object, graph });
  h.meta.push(row('kaUal', h.ual), row('contentScopeVersion', '"2"'),
    row('assertionVersion', '"1"'), row('assertionGraph', h.graph));
  const insert = h.internal.store.insert.bind(h.internal.store);
  vi.spyOn(h.internal.store, 'insert').mockImplementation(async (...args: unknown[]) => {
    await insert(...args);
    controller.abort(new Error('operation deadline expired during the dispatched write'));
  });
  const recovered = await h.internal.runGraphOwnedDurableRecoveryRound({
    ctx: createOperationContext('sync'), remotePeerId: PEER, contextGraphId: CG,
    recovery: { meta: { requesterScope: 'durable-recovery-meta:cancel-held' }, holdings: {} },
    options: { signal: controller.signal },
  });
  expect(controller.signal.aborted).toBe(true);
  expect(recovered.result.insertedMetaTriples).toBeGreaterThan(0);
  expect(recovered.result.complete).toBe(false);
  expect(recovered.result.verifiedHeldAssets).toBe(0);
  expect(recovered.decision).toEqual({ strategy: 'not-started' });
  expect(h.internal.syncCheckpoints.get(getSyncCheckpointKey(PEER, CG, false, 'data'))?.terminal).not.toBe(true);
  expect(h.dataRequests()).toBe(0);
  const pointers = await h.internal.store.query(`SELECT ?pointer WHERE { GRAPH <${graph}> { <${subject}> <${ns}assertionGraph> ?pointer } }`);
  expect(pointers.bindings).toEqual([{ pointer: h.graph }]);
}, 15_000);

it.each([false, true])('persists the discovered binding before held readiness (save fails: %s)', async failBindingSave => {
  const h = await createHeldProductionHarness({ unbound: true, failBindingSave });
  h.fetchMissingData();
  const recovered = await h.run();
  expect(h.dataRequests()).toBeGreaterThan(0);
  expect(recovered.result.verifiedHeldAssets ?? 0).toBe(0);
  expect(h.persist).toHaveBeenCalledWith(CG, expect.objectContaining({ onChainId: CG }), 'on-chain id binding', expect.any(Function));
  expect(recovered.outcome === 'terminal').toBe(!failBindingSave);
  expect(h.savedBindings).toEqual(failBindingSave ? [] : [CG]);
  expect(h.internal.subscribedContextGraphs.get(CG).onChainId).toBe(failBindingSave ? undefined : CG);
  expect(h.internal.syncCheckpoints.get(getSyncCheckpointKey(PEER, CG, false, 'data'))?.terminal === true).toBe(!failBindingSave);
}, 15_000);

it('fetches and repairs corrupt preexisting content before readiness', async () => {
  const h = await createHeldProductionHarness();
  await h.internal.store.delete(h.data);
  await h.internal.store.insert([{ ...h.data[0]!, object: '"tampered"' }]);
  h.fetchMissingData();
  syncProgressUsage.reset();
  const recovered = await h.run();
  // The store step and the recovery runner share this agent's record of the graph.
  expect(syncProgressUsage.take()).toMatchObject({ graphsReached: 1, assetsStored: 1, storedGraphs: 1 });
  expect(h.agent.countRecoveringContextGraphs()).toBe(0);
  expect(h.dataRequests()).toBeGreaterThan(0);
  expect(recovered.result.verifiedHeldAssets ?? 0).toBe(0);
  expect(recovered.outcome).toBe('terminal');
  const rows = await h.internal.store.query(`SELECT ?object WHERE { GRAPH <${h.graph}> { ?subject ?predicate ?object } }`);
  expect(rows.bindings).toEqual([{ object: '"held"' }]);

  // So does every later round of the agent: one that stores nothing finishes nothing.
  expect((await h.run()).outcome).toBe('terminal');
  expect(syncProgressUsage.take()).toMatchObject({ graphsReached: 0, assetsStored: 0 });
  await h.internal.store.delete(h.data);
  await h.internal.store.insert([{ ...h.data[0]!, object: '"tampered again"' }]);
  expect((await h.run()).outcome).toBe('terminal');
  expect(syncProgressUsage.take()).toMatchObject({ graphsReached: 1, assetsStored: 1 });
}, 15_000);

/** As the agent's own methods see it: they change the sync scope there. */
const scopeOwner = (agent: unknown) => (agent as { configOwner: AgentConfigOwner }).configOwner;

it('counts a graph while its transfer has stored something and still runs, as long as the node syncs it', async () => {
  const h = await createHeldProductionHarness();
  await h.internal.store.delete(h.data);
  await h.internal.store.insert([{ ...h.data[0]!, object: '"tampered"' }]);
  await h.seedSwmTwin('1');
  h.fetchMissingData();
  h.pause('reconcile');
  syncProgressUsage.reset();
  const recovering = () => h.agent.countRecoveringContextGraphs();
  // The scope is the one of the moment, not the one the agent was made with.
  expect(h.agent.trackSyncContextGraph(CG)).toBe(true);
  const run = h.run();
  await h.entered.promise;
  expect(syncProgressUsage.take()).toMatchObject({ graphsReached: 0, assetsStored: 1 });
  expect(recovering()).toBe(1);
  scopeOwner(h.agent).replaceSyncContextGraphs([]);
  expect(recovering()).toBe(0);
  h.release.resolve();
  expect((await run).outcome).toBe('terminal');
  expect(syncProgressUsage.take()).toMatchObject({ graphsReached: 1, assetsStored: 0 });
}, 15_000);

it('counts an asset that an exact request stored once, and its graph as reached only when a round confirms it', async () => {
  const h = await createHeldProductionHarness({ missingAsset: true });
  const { ual, graph } = h.missing!;
  h.agent.trackSyncContextGraph(CG);
  const exact = vi.spyOn(h.internal, 'syncExactKnowledgeAssetsFromPeerDetailed');
  const look = async () => {
    const { graphsReached, assetsStored } = syncProgressUsage.take();
    const { bindings } = await h.internal.store.query(`SELECT ?object WHERE { GRAPH <${graph}> { ?subject ?predicate ?object } }`);
    return { stored: bindings.map((row: { object: string }) => row.object), assetsStored, graphsReached,
      recovering: h.agent.countRecoveringContextGraphs(), exactRequests: exact.mock.calls.length };
  };
  // What the daemon's line would say before each round of the graph, and at the end.
  const lines: Array<Awaited<ReturnType<typeof look>>> = [];
  const round = h.internal.runGraphOwnedDurableRecoveryRound.bind(h.internal);
  vi.spyOn(h.internal, 'runGraphOwnedDurableRecoveryRound').mockImplementation(async (...args: unknown[]) => {
    lines.push(await look());
    return round(...args);
  });
  syncProgressUsage.reset();

  expect((await h.run()).outcome).toBe('terminal');

  expect([...lines, await look()]).toEqual([
    { stored: [], assetsStored: 0, graphsReached: 0, recovering: 0, exactRequests: 0 },
    { stored: ['"missing"'], assetsStored: 1, graphsReached: 0, recovering: 1, exactRequests: 1 },
    { stored: ['"missing"'], assetsStored: 0, graphsReached: 1, recovering: 0, exactRequests: 1 },
  ]);
  expect(exact.mock.calls[0]!.slice(0, 3)).toEqual([PEER, CG, [ual]]);
}, 15_000);

it('counts an exact request that finds no sync slot once, after the round before it had one, and asks again later', async () => {
  const h = await createHeldProductionHarness({ missingAsset: true, oneSyncSlot: true });
  h.agent.trackSyncContextGraph(CG);
  const { clock, advance } = manualClock();
  h.internal.durableRecovery = new DurableRecoveryRunner({
    progress: h.internal.durableRecovery.progress, turns: new DurableRecoveryTurns(clock),
  });
  const runs = vi.spyOn(h.internal.durableRecovery, 'run');
  const rounds = vi.spyOn(h.internal, 'runGraphOwnedDurableRecoveryRound');
  // Between the round and the exact request that it asks for, another graph's transfer takes the only slot.
  const transfer = { end: () => {}, done: Promise.resolve() };
  const request = h.internal.syncExactKnowledgeAssetsFromPeerDetailed.bind(h.internal);
  const exact = vi.spyOn(h.internal, 'syncExactKnowledgeAssetsFromPeerDetailed').mockImplementationOnce(async (...args: unknown[]) => {
    await new Promise<void>((started) => {
      transfer.done = h.internal.runContextGraphSyncWithBackpressure(createOperationContext('sync'), 'other', 'durable', 'durable:other',
        () => new Promise<void>((end) => { transfer.end = end; started(); }), { source: 'on-connect' });
    });
    return request(...args);
  });
  syncProgressUsage.reset();

  expect((await h.run()).outcome).toBe('deferred');
  expect(rounds).toHaveBeenCalledOnce();
  expect(exact).toHaveBeenCalledOnce();
  expect(syncProgressUsage.take()).toMatchObject({ durableDeferrals: 1, deferredGraphs: 1, assetsStored: 0, graphsReached: 0 });

  // Once the slot is free, the retry fetches the asset, and counts no refusal.
  transfer.end();
  await transfer.done;
  advance(1_000);
  await vi.waitFor(() => expect(runs).toHaveBeenCalledTimes(2));
  await expect(runs.mock.results[1]!.value).resolves.toMatchObject({ outcome: 'terminal' });
  expect(exact).toHaveBeenCalledTimes(2);
  expect(syncProgressUsage.take()).toMatchObject({ durableDeferrals: 0, deferredGraphs: 0, assetsStored: 1, graphsReached: 1 });
}, 15_000);

/** Which of these graphs the agent counts as recovering while an attempt of them has stored something. */
const countedOf = (agent: unknown, graphs: string[]) => graphs.filter((graph) => {
  const { progress } = (agent as { durableRecovery: { progress: DurableRecoveryProgress } }).durableRecovery;
  const attempt = progress.startAttempt(graph);
  progress.assetStored(graph);
  const counted = progress.recoveringGraphs() === 1;
  attempt.actionEnded('complete');
  attempt.attemptEnded('terminal');
  return counted;
});
/** The changes that a follower of the scope is told of, each with those of its graphs that the scope had by then. */
const toldBy = (owner: AgentConfigOwner) => {
  const told: Array<SyncScopeChange & { has: string[] }> = [];
  owner.syncScope.follow((change) => {
    told.push({ ...change, has: [...change.joined, ...change.left].filter(owner.syncScope.has) });
  });
  return told;
};
const scopeChange = (joined: string[], left: string[]) => ({ joined, left, has: joined });

it('counts in durable recovery only what the agent syncs, from the start and after every change', async () => {
  const configured = ['configured'];
  const created = await DKGAgent.create({ name: 'SyncScope', chainAdapter: new MockChainAdapter(), syncContextGraphs: configured });
  configured.push('added by the caller');
  expect(countedOf(created, configured)).toEqual(['configured']);
  expect(created.getSyncContextGraphIds()).toEqual(['configured']);

  const { agent } = await createHeldProductionHarness();
  const graphs = ['joined', 'stays'];
  expect(countedOf(agent, graphs)).toEqual([]);
  for (const graph of graphs) agent.subscribeToContextGraph(graph);
  expect(countedOf(agent, graphs)).toEqual(graphs);
  agent.unsubscribeFromContextGraph('joined');
  expect(countedOf(agent, graphs)).toEqual(['stays']);
  expect(agent.getSyncContextGraphIds()).toEqual(['stays']);
}, 15_000);

it('no longer syncs a graph this way once its catalog does', async () => {
  const { agent, internal } = await createHeldProductionHarness();
  for (const graph of ['catalog', 'stays']) agent.subscribeToContextGraph(graph);
  const told = toldBy(scopeOwner(agent));
  vi.spyOn(internal, 'rfc64LegacySwmGossipAllowedForContextGraph').mockImplementation((graph) => graph !== 'catalog');
  for (const graph of ['catalog', 'stays']) agent.subscribeToContextGraph(graph);
  expect(agent.getSyncContextGraphIds()).toEqual(['stays']);
  expect(told).toEqual([scopeChange([], ['catalog'])]);
}, 15_000);

it('changes the sync scope in its own copy of the config, not in the config that it was given', () => {
  const given = { name: 'node', syncContextGraphs: ['configured', 'twice', 'twice'] } as unknown as ResolvedDKGAgentConfig;
  const owner = new AgentConfigOwner(given);
  const { view } = owner;
  expect(view.syncContextGraphs).toEqual(['configured', 'twice']);
  const read = view.syncContextGraphs;
  owner.replaceSyncContextGraphs(['joined']);
  expect(given.syncContextGraphs).toEqual(['configured', 'twice', 'twice']);
  // Whoever holds the view sees every change, and a list that was read from it stays as it was.
  expect(view).toEqual({ name: 'node', syncContextGraphs: ['joined'] });
  owner.addSyncContextGraph('later');
  owner.removeSyncContextGraph('joined');
  expect(view.syncContextGraphs).toEqual(['later']);
  expect(read).toEqual(['configured', 'twice']);
});

it('adds and removes a single graph, and tells of it only when that changed something', () => {
  const owner = new AgentConfigOwner({ name: 'node' } as unknown as ResolvedDKGAgentConfig);
  const told = toldBy(owner);
  const change = (edit: () => boolean) => ({ changed: edit(), scope: owner.view.syncContextGraphs, told: told.splice(0) });
  expect(owner.view.syncContextGraphs).toEqual([]);
  expect(change(() => owner.addSyncContextGraph('a'))).toEqual({ changed: true, scope: ['a'], told: [scopeChange(['a'], [])] });
  expect(change(() => owner.addSyncContextGraph('b'))).toEqual({ changed: true, scope: ['a', 'b'], told: [scopeChange(['b'], [])] });
  expect(change(() => owner.addSyncContextGraph('a'))).toEqual({ changed: false, scope: ['a', 'b'], told: [] });
  expect(change(() => owner.removeSyncContextGraph('a'))).toEqual({ changed: true, scope: ['b'], told: [scopeChange([], ['a'])] });
  expect(change(() => owner.removeSyncContextGraph('a'))).toEqual({ changed: false, scope: ['b'], told: [] });
});

it('replaces the graphs in the order given, and tells only of the difference, all at once', () => {
  const owner = new AgentConfigOwner({ name: 'node', syncContextGraphs: ['leaves', 'stays'] } as unknown as ResolvedDKGAgentConfig);
  const told = toldBy(owner);
  const given = new Set(['one', 'stays']);
  owner.replaceSyncContextGraphs(given);
  // It keeps its own copy, whatever becomes of the set it was given.
  given.add('later');
  given.delete('stays');
  expect(owner.view.syncContextGraphs).toEqual(['one', 'stays']);
  expect(owner.syncScope.has('later')).toBe(false);
  expect(told.splice(0)).toEqual([scopeChange(['one'], ['leaves'])]);
  // The same graphs in another order change the list, not what is synced.
  owner.replaceSyncContextGraphs(['stays', 'one']);
  expect(owner.view.syncContextGraphs).toEqual(['stays', 'one']);
  expect(told).toEqual([]);

  // Any iterable will do, and is read once: a list that names a graph twice, or an iterator.
  for (const graphs of [['stays', 'two', 'stays'], new Set(['stays', 'two']).values()]) {
    owner.replaceSyncContextGraphs(['one', 'stays']);
    told.length = 0;
    owner.replaceSyncContextGraphs(graphs);
    expect(owner.view.syncContextGraphs).toEqual(['stays', 'two']);
    expect(told).toEqual([scopeChange(['two'], ['one'])]);
  }
});

it.each([
  { request: 'round', fails: 'before the agent admits it', recovering: 0 },
  { request: 'round', fails: 'once its work has started', recovering: 1 },
  { request: 'exact request', fails: 'before the agent admits it', recovering: 0 },
  { request: 'exact request', fails: 'once its work has started', recovering: 1 },
])('counts $recovering graphs when a $request fails $fails', async ({ request, fails, recovering }) => {
  const h = await createHeldProductionHarness();
  h.agent.trackSyncContextGraph(CG);
  if (request === 'exact request') {
    // A peer that served the graph, then no free slot: only the exact request between them can make the graph count.
    const round = (decision: DurableRecoveryRoundDecision, report: (admission: DurableSyncAdmissionBoundary) => void) => (
      async (...args: unknown[]) => {
        report((args[0] as AgentGraphOwnedRecoveryRequest).options!.admission!);
        return { result: createIncompleteDurableSyncResult(), decision };
      });
    vi.spyOn(h.internal, 'runGraphOwnedDurableRecoveryRound')
      .mockImplementationOnce(round({ strategy: 'exact-missing', batches: [[{ ual: h.ual, assertionVersion: '1' }]] }, (admission) => admission.startWork()))
      .mockImplementation(round({ strategy: 'not-started' }, (admission) => admission.defer()));
  }
  const failure = new Error(fails);
  const admit = h.internal.runContextGraphSyncWithBackpressure.bind(h.internal);
  const admission = vi.spyOn(h.internal, 'runContextGraphSyncWithBackpressure').mockImplementation(async (...args: unknown[]) => {
    if (recovering === 0) throw failure;
    const [ctx, contextGraphId, lane, label, , options] = args;
    return admit(ctx, contextGraphId, lane, label, async () => { throw failure; }, options);
  });
  const warn = vi.spyOn(h.internal.log, 'warn');
  expect((await h.run()).outcome).toBe(request === 'round' ? 'no-progress' : 'deferred');
  expect(admission).toHaveBeenCalledOnce();
  expect(warn.mock.calls.filter(([, message]) => String(message).endsWith(`failed: ${fails}`))).toHaveLength(1);
  expect(h.agent.countRecoveringContextGraphs()).toBe(recovering);
}, 15_000);

it('retries failed SWM twin cleanup on the next held recovery', async () => {
  const h = await createHeldProductionHarness();
  await h.seedSwmTwin('1');
  h.retire.mockRejectedValueOnce(new Error('temporary cleanup failure'));
  const recovered = await h.run();
  expect(recovered.outcome).toBe('terminal');
  expect(recovered.result.verifiedHeldAssets).toBe(1);
  expect(h.retire).toHaveBeenCalledTimes(1);
  expect(await h.internal.store.countQuads(h.swmGraph)).toBe(1);
  const replay = await h.run();
  expect(replay.outcome).toBe('terminal');
  expect(replay.result.verifiedHeldAssets).toBe(1);
  expect(h.retire).toHaveBeenCalledTimes(2);
  expect(await h.internal.store.countQuads(h.swmGraph)).toBe(0);
  expect(h.dataRequests()).toBe(0);
}, 15_000);

it('retains newer SWM content during held recovery', async () => {
  const h = await createHeldProductionHarness();
  await h.seedSwmTwin('2');
  const recovered = await h.run();
  expect(recovered.outcome).toBe('terminal');
  expect(recovered.result.verifiedHeldAssets).toBe(1);
  expect(await h.internal.store.countQuads(h.swmGraph)).toBe(1);
  expect(h.retire).not.toHaveBeenCalled();
  const rows = await h.internal.store.query(`SELECT ?object WHERE { GRAPH <${h.swmGraph}> { ?subject ?predicate ?object } }`);
  expect(rows.bindings).toEqual([{ object: '"newer"' }]);
  expect(h.dataRequests()).toBe(0);
}, 15_000);

it.each(['chain', 'worker', 'reconcile'].flatMap(phase =>
  ['clean', 'deactivate', 'recreate', 'equivalent', 'drop-graph', 'remove-subgraph'].map(change => [phase, change] as const)))(
  'fences held readiness through paused %s verification: %s', async (phase, change) => {
    const h = await createHeldProductionHarness();
    const { internal, subscription, entered, release, graph, agent } = h;
    if (phase === 'reconcile') await h.seedSwmTwin('1');
    h.pause(phase as 'chain' | 'worker' | 'reconcile');
    const run = h.run();
    try {
      await Promise.race([entered.promise, run.then(result => { throw new Error('Recovery ended before the paused verification: ' + JSON.stringify(result)); })]);
      if (change === 'deactivate') {
        const next = { ...subscription, subscribed: false }; continueContextGraphSubscriptionLine(subscription, next);
        internal.subscribedContextGraphs.set(CG, next);
      } else if (change === 'recreate') {
        internal.subscribedContextGraphs.delete(CG); internal.subscribedContextGraphs.set(CG, { ...subscription });
      } else if (change === 'equivalent') {
        const next = { ...subscription, name: 'renamed' }; continueContextGraphSubscriptionLine(subscription, next);
        internal.subscribedContextGraphs.set(CG, next);
      } else if (change === 'drop-graph') await internal.store.dropGraph(graph);
      else if (change === 'remove-subgraph') await agent.removeSubGraph(CG, 'reports');
    } finally { release.resolve(); }
    const recovered = await run;
    const valid = change === 'clean' || change === 'equivalent';
    expect(recovered.outcome === 'terminal').toBe(valid);
    expect(recovered.result.verifiedHeldAssets ?? 0).toBe(valid ? 1 : 0);
    expect(classifyDurableProgress(recovered.result, { complete: recovered.result.complete }).completedReadinessCleanly).toBe(valid);
    expect(internal.syncCheckpoints.get(getSyncCheckpointKey(PEER, CG, false, 'data'))?.terminal === true).toBe(valid);
    expect(h.dataRequests()).toBe(0);
    if (change === 'drop-graph' || change === 'remove-subgraph') expect(await internal.store.countQuads(graph)).toBe(0);
  }, 15_000,
);

it('settles held VM recovery on the first run with finalized snapshot cleanup enabled', async () => {
  const h = await createHeldProductionHarness({ finalizedCleanup: true });
  await h.seedSwmTwin('1');
  const recovered = await h.run();
  expect(recovered.outcome).toBe('terminal');
  expect(recovered.result.verifiedHeldAssets).toBe(1);
  expect(h.dataRequests()).toBe(0);
  expect(h.retire).toHaveBeenCalledOnce();
  expect(await h.internal.store.countQuads(h.swmGraph)).toBe(0);
  expect(h.markPublished).toHaveBeenCalled();
  expect(h.internal.syncCheckpoints.get(getSyncCheckpointKey(PEER, CG, false, 'data'))?.terminal).toBe(true);
}, 15_000);

it.each(['valid', 'wrong-graph', 'wrong-version', 'wrong-owner', 'wrong-scope', 'ambiguous-owner'])(
  'admits only authenticated lifecycle pointers during held recovery: %s', async fault => {
    const h = await createHeldProductionHarness();
    const ns = 'http://dkg.io/ontology/', subject = 'urn:held:new-lifecycle', graph = h.meta[0]!.graph;
    const row = (predicate: string, object: string) => ({ subject, predicate: ns + predicate, object, graph });
    const integer = (n: number) => `"${n}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
    h.meta.push(row('kaUal', fault === 'wrong-owner' ? 'urn:unheld' : h.ual),
      row('contentScopeVersion', integer(fault === 'wrong-scope' ? 1 : 2)),
      row('assertionVersion', integer(fault === 'wrong-version' ? 2 : 1)),
      row('assertionGraph', fault === 'wrong-graph' ? 'urn:forged-graph' : h.graph));
    if (fault === 'ambiguous-owner') h.meta.push(row('reservedUal', 'urn:unheld'));
    const recovered = await h.run();
    expect(recovered.outcome).toBe('terminal');
    expect(recovered.result.verifiedHeldAssets).toBe(1);
    expect(h.dataRequests()).toBe(0);
    const pointers = await h.internal.store.query(`SELECT ?pointer WHERE { GRAPH <${graph}> { <${subject}> <${ns}assertionGraph> ?pointer } }`);
    expect(pointers.bindings).toEqual(fault === 'valid' ? [{ pointer: h.graph }] : []);
  }, 15_000,
);

it.each(['accessPolicy', 'publisherPeerId', 'attribution'])(
  'repairs divergent descriptor metadata through authenticated replay: %s', async field => {
    const h = await createHeldProductionHarness();
    const predicate = field === 'attribution' ? 'http://www.w3.org/ns/prov#wasAttributedTo' : `http://dkg.io/ontology/${field}`;
    const row = { subject: h.ual, predicate, graph: h.meta[0]!.graph, object: '"ownerOnly"' };
    await h.internal.store.deleteByPattern({ subject: row.subject, predicate, graph: row.graph });
    await h.internal.store.insert([row]);
    h.fetchMissingData();
    const recovered = await h.run();
    expect(recovered.outcome).toBe('terminal');
    expect(recovered.result.verifiedHeldAssets ?? 0).toBe(0);
    expect(h.dataRequests()).toBeGreaterThan(0);
    const values = await h.internal.store.query(`SELECT ?value WHERE { GRAPH <${row.graph}> { <${h.ual}> <${predicate}> ?value } }`);
    expect(values.bindings).toEqual(field === 'attribution' ? []
      : [{ value: field === 'accessPolicy' ? '"public"' : '"publisher-peer"' }]);
  }, 15_000,
);

it('keeps a trusted local ACL instead of the peer public ACL while skipping DATA', async () => {
  const h = await createHeldProductionHarness({ localAccessPolicy: 'ownerOnly' }), predicate = 'http://dkg.io/ontology/accessPolicy';
  const recovered = await h.run();
  expect(recovered.outcome).toBe('terminal'); expect(recovered.result.verifiedHeldAssets).toBe(1);
  expect(h.dataRequests()).toBe(0);
  expect(await h.internal.store.query(`ASK { GRAPH <${h.meta[0]!.graph}> { <${h.ual}> <${predicate}> "ownerOnly" } }`))
    .toEqual({ type: 'boolean', value: true });
}, 15_000);

it('retains the receiver timestamp and stronger receipt provenance during held completion', async () => {
  const h = await createHeldProductionHarness(), ns = 'http://dkg.io/ontology/', graph = h.meta[0]!.graph;
  const row = (name: string, object: string) => ({ subject: h.ual, predicate: ns + name, object, graph });
  const local = [row('publishedAt', '"2020-02-03T04:05:06.000Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>'),
    row('confirmationKind', '"transaction"'), row('transactionHash', '"0x' + '42'.repeat(32) + '"'), row('materializedVersion', '"99:3"')];
  for (const q of local) await h.internal.store.deleteByPattern({ subject: h.ual, graph, predicate: q.predicate });
  await h.internal.store.insert(local);
  const recovered = await h.run();
  expect(recovered.outcome).toBe('terminal'); expect(recovered.result.verifiedHeldAssets).toBe(1);
  expect(h.dataRequests()).toBe(0);
  for (const q of local) expect(await h.internal.store.query(`ASK { GRAPH <${graph}> { <${h.ual}> <${q.predicate}> ${q.object} } }`))
    .toEqual({ type: 'boolean', value: true });
}, 15_000);

it('fences a local control-sidecar change after the content proof was acquired', async () => {
  const h = await createHeldProductionHarness(); h.pause('chain');
  const pending = h.run();
  try {
    await Promise.race([h.entered.promise, pending.then(() => { throw new Error('round ended before chain confirmation'); })]);
    await h.internal.store.deleteByPattern({ graph: LOCAL_TRUSTED_KA_CONTROLS_GRAPH, predicate: 'http://dkg.io/ontology/accessPolicy' });
    await replaceLocallyTrustedKnowledgeAssetControlEnvelope(h.internal.store, h.ual,
      { assertionVersion: '1', merkleRoot: h.root },
      { accessPolicy: 'ownerOnly', publisherPeerId: 'publisher-peer', allowedPeers: [] });
  } finally { h.release.resolve(); }
  const recovered = await pending;
  expect(recovered.outcome).not.toBe('terminal');
  expect(recovered.result.verifiedHeldAssets ?? 0).toBe(0);
  expect(h.internal.syncCheckpoints.get(getSyncCheckpointKey(PEER, CG, false, 'data'))?.terminal).not.toBe(true);
}, 15_000);
