import { ContextGraphPersistenceCoordinator } from '../src/context-graph-persistence-coordinator.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockChainAdapter, buildKnowledgeAssetUal } from '@origintrail-official/dkg-chain';
import { contextGraphWorkspaceTopic, createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import { DKGAgent } from '../src/index.js';
import type { CursorState } from '../src/reconcile-cursor.js';
import { packKnowledgeAssetIdFromIdentity } from '../src/ka-identity.js';
import { graphHoldsTriple, knowledgeAssetVerifiedMemoryGraph, stageKnowledgeAssetInSharedMemory } from './_helpers/staged-knowledge-asset.js';
import type { ContextGraphMembershipRecord, ContextGraphSub, ContextGraphSubInput, ContextGraphSubscriptionRecord } from '../src/dkg-agent-types.js';

const LOCAL = 'activation-custody';
const HASH = ethers.keccak256(ethers.toUtf8Bytes(LOCAL)).toLowerCase();
const SLOT = '582';
interface Internals {
  contextGraphPersistence: ContextGraphPersistenceCoordinator;
  subscribedContextGraphs: Map<string, ContextGraphSub>;
  wireIdToLocalCgId: Map<string, string>;
  reconcileCursors: Map<string, CursorState>;
  config: { syncContextGraphs?: string[] };
  swmHostModeHandlers: Map<string, GossipHandler>;
  swmHostModeSubscribed: Map<string, unknown>;
  setContextGraphSubscription(id: string, next: ContextGraphSubInput, options: { persist: false }): ContextGraphSub;
}
type GossipHandler = (topic: string, data: Uint8Array, from: string) => void | Promise<void>;
class Gossip {
  readonly subscribed = new Set<string>();
  readonly handlers = new Map<string, GossipHandler[]>();
  subscribe(topic: string) { this.subscribed.add(topic); }
  unsubscribe(topic: string) { this.subscribed.delete(topic); this.handlers.delete(topic); }
  onMessage(topic: string, handler: GossipHandler) { this.handlers.set(topic, [...(this.handlers.get(topic) ?? []), handler]); }
  offMessage(topic: string, handler: GossipHandler) { this.handlers.set(topic, (this.handlers.get(topic) ?? []).filter(value => value !== handler)); }
  async deliver(topic: string, data: Uint8Array, from: string) {
    if (!this.subscribed.has(topic)) return;
    for (const handler of this.handlers.get(topic) ?? []) await handler(topic, data, from);
  }
  async publish() {}
  getSubscribers() { return []; }
}
const agents: DKGAgent[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) {
    await agent.stop();
    await agent.store.close();
  }
  for (const directory of tempDirs.splice(0)) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function fixture(role: 'member' | 'host', options: { target?: 'member' | 'host'; foreign?: boolean; reverse?: boolean; ordinal?: number; ack?: boolean } = {}) {
  const saved: ContextGraphSubscriptionRecord = {
    id: LOCAL, subscribed: options.target !== 'host', coreHosted: options.target === 'host' ? true : undefined, synced: true, sharedMemorySynced: true,
    metaSynced: true, syncScoped: true, onChainId: SLOT, onChainHash: HASH,
    lastReconciledOrdinal: options.ordinal ?? 77,
  };
  const wire = { ...saved, id: HASH, subscribed: role === 'member', coreHosted: role === 'host', onChainId: options.foreign ? '323' : SLOT, lastReconciledOrdinal: options.ordinal ?? 17 };
  let retained: ContextGraphSubscriptionRecord[] = options.ack ? [wire] : options.reverse ? [saved, wire] : [wire, saved];
  const originalRetained = retained.map(row => ({ ...row }));
  const save = vi.fn(async (row: ContextGraphSubscriptionRecord) => { retained = [...retained.filter(old => old.id !== row.id), { ...row }]; });
  const remove = vi.fn(async (id: string) => { retained = retained.filter(row => row.id !== id); });
  const members = new Map<string, ContextGraphMembershipRecord & { updatedAt: number }>();
  const key = (cg: string, kind: string, principal: string) => [cg, kind, principal].join('\0');
  const memberSave = vi.fn(async (row: ContextGraphMembershipRecord & { updatedAt: number }) => { members.set(key(row.contextGraphId, row.principalType, row.principalId), { ...row }); });
  const memberRemove = vi.fn(async (cg: string, kind: string, principal: string) => { members.delete(key(cg, kind, principal)); });
  const chain = new MockChainAdapter('mock:31337', undefined, { initialContextGraphId: options.foreign ? 323n : 582n });
  for (let id = options.foreign ? 323n : 582n; id <= 582n; id++) {
    await chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1, nameHash: id === 323n || id === 582n ? HASH : ethers.ZeroHash });
  }
  if (options.foreign) await chain.__transferContextGraphOwnership(582n, '0x2222222222222222222222222222222222222222');
  const core = role === 'host' || options.target === 'host';
  const dataDir = core ? await mkdtemp(join(tmpdir(), 'dkg-activation-custody-')) : undefined;
  if (dataDir) tempDirs.push(dataDir);
  const agent = await DKGAgent.create({
    name: 'ActivationCustody', chainAdapter: chain, nodeRole: core ? 'core' : 'edge', dataDir,
    swmHostMode: { enabled: true, stripCiphertext: false },
    rfc64CatalogActivation: { enabled: false }, contextGraphSubscriptionRehydrationEnabled: false,
    contextGraphSubscriptionStore: { loadAll: async () => retained.map(row => ({ ...row })), save, delete: remove },
    contextGraphMembershipStore: { loadAll: async () => [...members.values()], upsert: memberSave, delete: memberRemove },
  });
  agents.push(agent);
  (agent as unknown as { node: unknown }).node = { peerId: '12D3KooWActivationCustody', libp2p: { getPeers: () => [] } };
  const gossip = new Gossip();
  (agent as unknown as { gossip: Gossip }).gossip = gossip;
  const state = agent as unknown as Internals;
  if (core) await agent.initializeSwmHostModeStore();
  if (options.reverse) await agent.rehydrateContextGraphSubscriptions(null);
  state.setContextGraphSubscription(HASH, { ...wire, syncMode: 'always-on' }, { persist: false });
  if (role === 'member') agent.subscribeToContextGraph(HASH, { persist: false, trackSyncScope: options.foreign === true || options.ack === true });
  if (!options.reverse) await agent.rehydrateContextGraphSubscriptions(null);
  if (role === 'host') {
    await expect(agent.enableSwmHostModeFor(HASH)).resolves.toMatchObject({ subscribed: true, hostingEnabled: true });
  }
  const drain = async () => {
    for (const id of [LOCAL, HASH]) {
      await state.contextGraphPersistence.enqueueSubscription(id, async () => undefined);
      await state.contextGraphPersistence.enqueueMembership({ contextGraphId: id, principalType: 'node', principalId: agent.peerId }, async () => undefined);
      if (core) await agent.awaitHostModePersistence(id);
    }
  };
  for (const id of options.ack ? [HASH] : [LOCAL, HASH]) await agent.upsertContextGraphMember({
    contextGraphId: id, principalType: 'node', principalId: agent.peerId,
    role: 'subscriber', status: 'active', source: 'subscription', metadata: { onChainId: SLOT },
  }, { strict: true });
  await drain();
  const originalWire = state.subscribedContextGraphs.get(HASH)!;
  const originalWireSnapshot = { ...originalWire };
  const originalLocal = { ...state.subscribedContextGraphs.get(LOCAL)! };
  const originalMembers = [...members.values()].map(row => ({ ...row }));
  const hostTopic = contextGraphWorkspaceTopic(HASH);
  const probe = new Uint8Array([1]);
  const ingest = vi.spyOn(agent, 'ingestSwmHostModeEnvelope'); // Native defensive ingest runs unchanged.
  const assertHostLive = async () => {
    if (role !== 'host') return;
    expect(state.swmHostModeHandlers.size).toBe(1);
    expect(state.swmHostModeSubscribed.has(HASH)).toBe(true);
    expect(gossip.subscribed.has(hostTopic)).toBe(true);
    expect(gossip.handlers.get(hostTopic)).toEqual([state.swmHostModeHandlers.get(HASH)]);
    ingest.mockClear();
    await gossip.deliver(hostTopic, probe, 'owned-custody-probe');
    expect(ingest).toHaveBeenCalledExactlyOnceWith(HASH, probe, 'owned-custody-probe');
    await ingest.mock.results[0].value;
  };
  await assertHostLive();
  const originalTopics = new Set(gossip.subscribed);
  const originalHandlers = new Map([...gossip.handlers].map(([topic, handlers]) => [topic, [...handlers]]));
  save.mockClear(); remove.mockClear(); memberSave.mockClear(); memberRemove.mockClear();
  const unchanged = () => {
    expect(state.subscribedContextGraphs.get(HASH)).toBe(originalWire);
    expect(originalWire).toEqual(originalWireSnapshot);
    expect(state.subscribedContextGraphs.get(LOCAL)).toEqual(originalLocal);
    expect(state.wireIdToLocalCgId.get(HASH)).toBe(HASH);
    expect(retained).toEqual(originalRetained);
    expect([...members.values()]).toEqual(originalMembers);
    expect(gossip.subscribed).toEqual(originalTopics);
    expect(save).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
    expect(memberSave).not.toHaveBeenCalled(); expect(memberRemove).not.toHaveBeenCalled();
  };
  const retainedRows = () => retained.map(row => ({ ...row }));
  const retainedMembers = () => [...members.values()].map(row => ({ ...row }));
  return { agent, state, saved, originalWire, originalWireSnapshot, originalRetained, originalMembers, originalTopics, originalHandlers, gossip, assertHostLive, ingest, hostTopic, probe, retainedRows, retainedMembers, drain, unchanged, save, memberSave, remove, memberRemove, chain };
}

describe('persisted activation commits admitted wire adoption after successful effects', () => {
  async function restart(f: Awaited<ReturnType<typeof fixture>>, enabled: boolean, reverse = false) {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-restart-custody-'));
    tempDirs.push(dir);
    const restored = await DKGAgent.create({
      name: 'RestartCustody', chainAdapter: f.chain, nodeRole: 'core', dataDir: dir,
      rfc64CatalogActivation: { enabled: false }, syncContextGraphs: [HASH], contextGraphSubscriptionRehydrationEnabled: enabled,
      contextGraphSubscriptionStore: { loadAll: async () => reverse ? f.retainedRows().reverse() : f.retainedRows(), save: f.save, delete: f.remove },
      contextGraphMembershipStore: { loadAll: async () => f.retainedMembers(), upsert: f.memberSave, delete: f.memberRemove },
    });
    agents.push(restored);
    const runtime = restored as unknown as Internals;
    (restored as any).node = (f.agent as any).node;
    (restored as any).gossip = new Gossip();
    const sync = vi.spyOn(restored, 'trackSyncContextGraph');
    await restored.rehydrateContextGraphSubscriptions(f.retainedMembers());
    return { restored, runtime, sync };
  }

  it.each([false, true])('keeps both dormant identities until an explicit wire subscription, reverse=%s', async reverse => {
    const f = await fixture('member', { target: 'host', ack: true });
    vi.spyOn(f.agent as any, 'vmReconcileEnabled').mockReturnValue(true);
    await expect(f.agent.recordCoreHostedPublicCg(SLOT, LOCAL, { durable: true, nudge: false })).resolves.toBe('recorded');
    await f.drain();
    const { restored, runtime } = await restart(f, false, reverse);
    for (const id of [LOCAL, HASH]) {
      expect(runtime.subscribedContextGraphs.get(id)).toMatchObject({ onChainId: SLOT, subscribed: false });
    }
    expect(runtime.wireIdToLocalCgId.get(HASH)).toBe(HASH);
    restored.subscribeToContextGraph(HASH, { deferSharedMemoryGossipSubscribe: true });
    expect(runtime.subscribedContextGraphs.get(HASH)?.subscribed).toBe(true);
    expect(runtime.subscribedContextGraphs.get(LOCAL)?.subscribed).toBe(false);
    expect(runtime.wireIdToLocalCgId.get(HASH)).toBe(HASH);
  });

  it('retains a saved member and its wire route across a host-only ACK, refresh and restart', async () => {
    const f = await fixture('member', { target: 'host', ack: true });
    const { agent, state } = f;
    vi.spyOn(agent as any, 'vmReconcileEnabled').mockReturnValue(true);
    await expect(agent.recordCoreHostedPublicCg(SLOT, LOCAL, { durable: true, nudge: false })).resolves.toBe('recorded');
    await f.drain();
    const host = state.subscribedContextGraphs.get(LOCAL)!;
    expect(host).toMatchObject({ subscribed: false, coreHosted: true, onChainHash: HASH });
    state.setContextGraphSubscription(LOCAL, { ...host, synced: !host.synced }, { persist: false });
    expect(state.subscribedContextGraphs.get(HASH)).toBe(f.originalWire);
    expect(state.wireIdToLocalCgId.get(HASH)).toBe(HASH);
    expect(f.retainedRows()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: HASH, subscribed: true, syncScoped: true }),
      expect.objectContaining({ id: LOCAL, subscribed: false, coreHosted: true, onChainId: SLOT }),
    ]));
    expect(f.retainedMembers()).toEqual(expect.arrayContaining(f.originalMembers));
    const { restored, runtime, sync } = await restart(f, true);
    expect(sync).toHaveBeenCalledWith(HASH);
    expect(runtime.subscribedContextGraphs.get(HASH)).toMatchObject({ subscribed: true, onChainId: SLOT });
    expect(runtime.subscribedContextGraphs.get(LOCAL)).toMatchObject({ coreHosted: true, onChainId: SLOT });
    expect(runtime.config.syncContextGraphs).toContain(HASH);
    expect(runtime.wireIdToLocalCgId.get(HASH)).toBe(HASH);
    expect(f.remove).not.toHaveBeenCalledWith(HASH);

    // Only an actual membership transfer should adopt the same-slot member.
    restored.subscribeToContextGraph(LOCAL, { deferSharedMemoryGossipSubscribe: true });
    expect(runtime.subscribedContextGraphs.get(LOCAL)).toMatchObject({ subscribed: true, coreHosted: true });
    expect(runtime.subscribedContextGraphs.has(HASH)).toBe(false);
    expect(runtime.wireIdToLocalCgId.get(HASH)).toBe(LOCAL);
    for (const id of [LOCAL, HASH]) {
      await runtime.contextGraphPersistence.enqueueSubscription(id, async () => undefined);
      await runtime.contextGraphPersistence.enqueueMembership({ contextGraphId: id, principalType: 'node', principalId: restored.peerId }, async () => undefined);
    }
    expect(f.retainedRows().find(row => row.id === LOCAL)).toMatchObject({ subscribed: true, coreHosted: true });
    expect(f.retainedRows().some(row => row.id === HASH)).toBe(false);
    expect(f.retainedMembers().map(row => row.contextGraphId)).toContain(LOCAL);
    expect(f.retainedMembers().map(row => row.contextGraphId)).not.toContain(HASH);
  });

  const ordinaryCases = [false, true].flatMap(reverse => (['always-on', 'on-demand'] as const).map(syncMode => ({ reverse, syncMode })));
  it.each(ordinaryCases)('preserves admitted Core custody through ordinary dormant subscribe/unsubscribe reverse=$reverse mode=$syncMode', async ({ reverse, syncMode }) => {
    const f = await fixture('host', { reverse, ordinal: 0 });
    expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({ subscribed: false, coreHosted: false, onChainId: SLOT });
    expect(f.originalWire).toMatchObject({ subscribed: false, coreHosted: true, onChainId: SLOT });
    await f.assertHostLive();

    f.agent.subscribeToContextGraph(LOCAL, { syncMode, deferSharedMemoryGossipSubscribe: true });
    await f.drain();
    expect(f.state.subscribedContextGraphs.has(HASH)).toBe(false);
    expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({ subscribed: true, coreHosted: true, onChainId: SLOT, onChainHash: HASH, syncMode: 'always-on' });
    await f.assertHostLive();

    f.agent.unsubscribeFromContextGraph(LOCAL);
    await f.agent.reconcileSwmHostModeSubscription(LOCAL);
    await f.drain();
    expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({ subscribed: false, coreHosted: true, onChainId: SLOT });
    expect(f.retainedRows()).toEqual([expect.objectContaining({ id: LOCAL, subscribed: false, coreHosted: true, onChainId: SLOT })]);
    await f.assertHostLive();

    const author = '0x9277a1a194fcadbb60d8df0c472e7909ead50e33';
    const scope = createGraphKnowledgeAssetScope(buildKnowledgeAssetUal(f.chain.chainId, author, 1n), '1');
    const triple = { subject: 'urn:custody:missed-ka', predicate: 'http://schema.org/name', object: '"retained Core custody"' };
    f.chain.getLatestMerkleRootAuthor = async () => author;
    f.chain.__registerKC({
      kaId: packKnowledgeAssetIdFromIdentity({ agentAddress: author, kaNumber: 1n }),
      contextGraphId: BigInt(SLOT), merkleRootHex: ethers.hexlify(computeFlatKCRootV10([{ ...triple, graph: '' }], [])), chunks: [],
    });
    await stageKnowledgeAssetInSharedMemory({ store: f.agent.store, contextGraphId: LOCAL, scope, triples: [triple], shareOperationId: 'custody-missed-share' });
    const verifiedGraph = knowledgeAssetVerifiedMemoryGraph(LOCAL, scope);
    await expect(graphHoldsTriple(f.agent.store, verifiedGraph, triple)).resolves.toBe(false);
    await f.agent.runVmReconcileForCg(LOCAL);
    await expect(graphHoldsTriple(f.agent.store, verifiedGraph, triple)).resolves.toBe(true);
    expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({ subscribed: false, coreHosted: true, lastReconciledOrdinal: 1 });
    await f.drain();
  });
  it('rejects a stale activation before the canonical write retires Core custody', async () => {
    const f = await fixture('host');
    await expect(f.agent.activatePersistedContextGraphSubscriptionRecord(f.saved, {
      prepare: async () => {
        const live = f.state.subscribedContextGraphs.get(LOCAL)!;
        f.agent.setContextGraphSubscription(LOCAL, { ...live, subscribed: false, pendingMeta: true },
          { persist: false, deferWireAdoption: true });
      },
    })).rejects.toThrow('ownership changed');
    expect(f.state.subscribedContextGraphs.get(HASH)).toBe(f.originalWire);
    expect(f.state.subscribedContextGraphs.get(LOCAL)?.pendingMeta).toBe(true);
    expect(f.state.subscribedContextGraphs.get(LOCAL)?.subscribed).toBe(false);
    expect(f.remove).not.toHaveBeenCalled();
    await f.assertHostLive(); await f.drain();
  });

  it('keeps no-op row identity and independent custody across repeated canonical writes', async () => {
    const f = await fixture('host');
    const before = f.state.subscribedContextGraphs.get(LOCAL)!;
    for (let i = 0; i < 2; i++) {
      expect(f.agent.setContextGraphSubscription(LOCAL, { ...before },
        { persist: false, deferWireAdoption: true })).toBe(before);
    }
    await f.drain(); f.unchanged(); await f.assertHostLive();
  });

  it('stops dispatch when the native host listener is unwired', async () => {
    const f = await fixture('host');
    f.agent.unwireSwmHostModeHandler(HASH);
    expect(f.state.swmHostModeHandlers.has(HASH)).toBe(false);
    expect(f.state.swmHostModeSubscribed.has(HASH)).toBe(false);
    f.ingest.mockClear();
    await f.gossip.deliver(f.hostTopic, f.probe, 'owned-retired-probe');
    expect(f.ingest).not.toHaveBeenCalled();
    await f.drain();
  });


  it.each(['member', 'host'] as const)('keeps admitted %s runtime and durable custody when prepare fails', async role => {
    const f = await fixture(role);
    await expect(f.agent.activatePersistedContextGraphSubscriptionRecord(f.saved, {
      prepare: async () => { throw new Error('owned prepare failure'); },
    })).rejects.toThrow('owned prepare failure');
    await f.drain(); f.unchanged(); await f.assertHostLive();
  });

  it.each(['member', 'host'] as const)('keeps admitted %s custody after a post-subscribe failure', async role => {
    const f = await fixture(role);
    vi.spyOn(f.agent, 'persistLocalNodeMembership').mockImplementation(() => { throw new Error('owned membership boundary failure'); });
    await expect(f.agent.activatePersistedContextGraphSubscriptionRecord(f.saved)).rejects.toThrow('owned membership boundary failure');
    await f.drain(); f.unchanged(); await f.assertHostLive();
  });

  it.each(['member', 'host'] as const)('still commits verified %s adoption after successful preparation', async role => {
    const f = await fixture(role);
    await f.agent.activatePersistedContextGraphSubscriptionRecord(f.saved);
    await f.drain();
    expect(f.state.subscribedContextGraphs.has(HASH)).toBe(false);
    expect(f.state.wireIdToLocalCgId.get(HASH)).toBe(LOCAL);
    expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({
      subscribed: true, onChainId: SLOT, onChainHash: HASH, lastReconciledOrdinal: 77,
    });
    expect(f.state.subscribedContextGraphs.get(LOCAL)?.coreHosted === true).toBe(role === 'host');
    expect(f.remove).toHaveBeenCalledWith(HASH);
  });

  it.each(['unsubscribe', 'replacement'] as const)('does not restore old inactive intent over a concurrent %s', async action => {
    const f = await fixture('member');
    let current: ContextGraphSub | undefined;
    let currentWireOwner: string | undefined;
    await expect(f.agent.activatePersistedContextGraphSubscriptionRecord(f.saved, {
      prepare: async () => {
        if (action === 'unsubscribe') f.agent.unsubscribeFromContextGraph(LOCAL);
        else f.state.setContextGraphSubscription(LOCAL, { subscribed: false, synced: false, onChainId: '777', onChainHash: HASH }, { persist: false });
        current = f.state.subscribedContextGraphs.get(LOCAL);
        currentWireOwner = f.state.wireIdToLocalCgId.get(HASH);
        throw new Error('owned activation superseded');
      },
    })).rejects.toThrow('owned activation superseded');
    await f.drain();
    expect(f.state.subscribedContextGraphs.get(LOCAL)).toBe(current);
    expect(f.state.subscribedContextGraphs.get(HASH)).toBe(f.originalWire);
    expect(f.originalWire).toEqual(f.originalWireSnapshot);
    expect(f.state.wireIdToLocalCgId.get(HASH)).toBe(currentWireOwner);
  });
});


const foreignCases = (['member', 'host'] as const).flatMap(target => (
  (['member', 'host'] as const).flatMap(wire => [false, true].map(reverse => ({ target, wire, reverse })))
));
describe('activation commit preserves a different numeric slot with the same commitment', () => {
  it.each(foreignCases)('preserves wire $wire slot323 while activating $target slot582 reverse=$reverse', async ({ target, wire, reverse }) => {
    const f = await fixture(wire, { target, foreign: true, reverse });
    const cursor: CursorState = { watermark: 17, ahead: new Map([[20, 123]]), scanOrdinal: 23 };
    f.state.reconcileCursors.set(HASH, cursor);
    const scopeBefore = [...(f.state.config.syncContextGraphs ?? [])];
    if (wire === 'member') { expect(scopeBefore).toContain(HASH); expect(f.originalHandlers.size).toBeGreaterThan(0); }
    await expect(f.agent.resolveContextGraphOnChainIdReference('#323')).resolves.toMatchObject({ kind: 'resolved', contextGraphId: HASH, onChainId: '323', nameHash: HASH });
    expect(f.chain.getContextGraph(323n)!.manager).not.toBe(f.chain.getContextGraph(582n)!.manager);

    await f.agent.activatePersistedContextGraphSubscriptionRecord(f.saved);
    await f.drain();

    expect(f.state.subscribedContextGraphs.get(HASH)).toBe(f.originalWire);
    expect(f.originalWire).toEqual(f.originalWireSnapshot);
    expect(f.state.wireIdToLocalCgId.get(HASH)).toBe(HASH);
    expect(f.retainedRows()).toEqual(f.originalRetained);
    expect(f.retainedMembers().filter(row => row.contextGraphId === HASH)).toEqual(f.originalMembers.filter(row => row.contextGraphId === HASH));
    expect(f.remove).not.toHaveBeenCalledWith(HASH);
    expect(f.memberRemove.mock.calls.filter(([id]) => id === HASH)).toEqual([]);
    for (const topic of f.originalTopics) expect(f.gossip.subscribed.has(topic)).toBe(true);
    for (const [topic, handlers] of f.originalHandlers) expect(f.gossip.handlers.get(topic)).toEqual(handlers);
    for (const id of scopeBefore) expect(f.state.config.syncContextGraphs).toContain(id);
    expect(f.state.reconcileCursors.get(HASH)).toBe(cursor);
    expect(cursor).toEqual({ watermark: 17, ahead: new Map([[20, 123]]), scanOrdinal: 23 });
    expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({ subscribed: target === 'member', onChainId: SLOT, lastReconciledOrdinal: 77 });
    expect(f.state.subscribedContextGraphs.get(LOCAL)?.coreHosted === true).toBe(target === 'host');
    await expect(f.agent.resolveContextGraphOnChainIdReference('#323')).resolves.toMatchObject({ kind: 'resolved', contextGraphId: HASH, onChainId: '323' });
    await expect(f.agent.resolveContextGraphOnChainIdReference('#582')).resolves.toMatchObject({ kind: 'resolved', contextGraphId: LOCAL, onChainId: SLOT });
    await f.assertHostLive();
  });
});
