// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contextGraphDataGraphUri, createOperationContext } from '@origintrail-official/dkg-core';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import { SyncVerifyWorker } from '../src/sync-verify-worker.js';
import * as verification from '../src/sync-verify-worker-impl.js';
import { encodeChangelogResponse, type ChangelogDeltaRecord } from '../src/sync/changelog/wire.js';
import { foreignRecordSubjects, graphsOutsideOf, keptContextGraphIdsInside, ownsStoredGraph, ownSyncedRows } from '../src/sync/owned-graphs.js';
import { describeDurableHoldingsPlan, planDurableDataFromHoldings } from '../src/sync/requester/durable-data-holdings.js';
import { confirmOwnHeldAssets, proveOwnHeldAssets } from '../src/sync/requester/own-held-assets.js';
import { CG, PEER, createHeldProductionHarness, stopHeldProductionAgents } from './_helpers/durable-held-production.js';
import { DKG_NS, subGraphRegistrationQuads, workspaceOpQuads } from './_helpers/sync-responder.js';

const PARENT = '0x1111111111111111111111111111111111111111/library';
const CHILD = `${PARENT}/notes`;
const P = contextGraphDataGraphUri(PARENT);
const C = contextGraphDataGraphUri(CHILD);
const keeps = (id: string) => id === PARENT || id === CHILD;
const row = (graph: string, value: string, predicate = 'http://schema.org/name'): Quad =>
  ({ graph, subject: `urn:row:${value}`, predicate, object: JSON.stringify(value) });

beforeEach(() => {
  // The verification itself, without the thread that a source run has no build for.
  const worker = Object.create(SyncVerifyWorker.prototype);
  worker.close = async () => undefined;
  worker.dispatch = async (method: string, ...args: never[]) => {
    const name = ({ processDurableBatch: 'processDurableBatchForWire', parseAndFilter: 'parseAndFilterNQuads' } as Record<string, string>)[method] ?? method;
    return (verification as unknown as Record<string, (...input: never[]) => unknown>)[name]!(...args);
  };
  vi.spyOn(DKGAgent.prototype as any, 'getOrCreateSyncVerifyWorker').mockReturnValue(worker);
});
afterEach(async () => { await stopHeldProductionAgents(); vi.restoreAllMocks(); });

describe('a durable pull stores what its context graph owns', () => {
  const child = `${CG}/reports`;
  const childUri = contextGraphDataGraphUri(child);
  /** The peer serves one asset in the sub-graph "reports", and one plain row of that sub-graph's metadata. */
  async function pull(keepsChild: boolean) {
    const h = await createHeldProductionHarness();
    await h.internal.store.delete([...h.data, ...h.meta]);
    await h.internal.store.dropGraph(h.graph);
    h.meta.push(row(`${childUri}/_meta`, 'served-row'));
    if (keepsChild) h.agent.setContextGraphSubscription(child, { subscribed: true, synced: true, metaSynced: true } as never);
    h.fetchMissingData();
    const stored = async () => ({
      asset: await h.internal.store.countQuads(h.graph),
      row: await h.internal.store.countQuads(`${childUri}/_meta`),
      record: ((await h.internal.store.query(`SELECT ?p WHERE { GRAPH <did:dkg:context-graph:${CG}/_meta> { <${h.ual}> ?p ?o } }`)) as { bindings: unknown[] }).bindings.length,
    });
    return { h, stored, before: await stored(), outcome: (await h.run()).outcome };
  }

  it('an asset and its records in a sub-graph of its own', async () => {
    const { stored, outcome } = await pull(false);
    expect(outcome).toBe('terminal');
    expect(await stored()).toMatchObject({ asset: 1, row: 1 });
    expect((await stored()).record).toBeGreaterThan(0);
  }, 60_000);

  it('nothing in a graph that another kept context graph owns, and the round still ends', async () => {
    const { h, stored, before, outcome } = await pull(true);
    expect(outcome).toBe('terminal');
    expect(await stored()).toEqual(before);
    expect(before).toEqual({ asset: 0, row: 0, record: 0 });
    // The peer lists the asset again next time: it is settled, so its data are not fetched again.
    const requests = h.dataRequests();
    expect((await h.run()).outcome).toBe('terminal');
    expect(h.dataRequests()).toBe(requests);
    expect(await stored()).toEqual(before);
  }, 60_000);
});

describe('what a peer lists for another kept context graph counts as settled', () => {
  const copies = [{ ual: 'own', assertionGraph: `${P}/own/_verifiable_memory/a/1` }, { ual: 'child', assertionGraph: `${C}/_verifiable_memory/a/2` }];
  const request = { contextGraphId: PARENT, descriptors: copies } as never;

  it('without a read, a chain check or a claim on the asset', async () => {
    const proof = { held: new Map([['own', 1]]), retain: vi.fn(), reconcile: vi.fn(async () => {}), assertCurrent: vi.fn(), close: vi.fn() };
    const prove = vi.fn(async (_request: { descriptors: readonly unknown[] }) => proof);
    const result = (await proveOwnHeldAssets(prove as never, keeps)(request))!;
    expect(prove.mock.calls[0]![0].descriptors).toEqual([copies[0]]);
    expect(['own', 'child', 'missing'].map(ual => result.held.has(ual))).toEqual([true, true, false]);
    expect(result.held.elsewhere).toBe(1);
    result.retain(new Set(['own', 'child']));
    expect(proof.retain).toHaveBeenCalledWith(new Set(['own']));
    await result.reconcile!({} as never); result.assertCurrent(); result.close();
    for (const call of [proof.reconcile, proof.assertCurrent, proof.close]) expect(call).toHaveBeenCalledTimes(1);
    const confirm = vi.fn(async (_request: { descriptors: readonly unknown[] }) => {});
    await confirmOwnHeldAssets(confirm as never, keeps)(request, result.held);
    expect(confirm.mock.calls[0]![0].descriptors).toEqual([copies[0]]);
  });

  it('and a page with only own assets is proved as it came', async () => {
    const prove = vi.fn(async () => undefined);
    expect(await proveOwnHeldAssets(prove, keeps)({ contextGraphId: PARENT, descriptors: [copies[0]] } as never)).toBeUndefined();
    expect(await proveOwnHeldAssets(prove, keeps)(request)).toBeUndefined();
    expect(prove).toHaveBeenCalledTimes(2);
  });

  it.each([[true], [false]])('and the limits of a check and what it left go through (own assets only: %s)', async ownOnly => {
    const unfinished = { assets: new Set(['own']), contentReads: 0, lostContent: false }, limits = { limited: true, brief: true };
    const prove = vi.fn(async (..._args: unknown[]) => ({ held: new Set<string>(), unfinished }));
    const result = await proveOwnHeldAssets(prove as never, keeps)(
      { contextGraphId: PARENT, descriptors: ownOnly ? [copies[0]] : copies } as never, limits);
    expect(prove.mock.calls[0]![1]).toBe(limits);
    expect(result!.unfinished).toBe(unfinished);
  });

  it('beside assets that are held, missing or not checked yet', () => {
    const uals = ['held', 'missing', 'unread', 'child'];
    const manifest = { manifestRowCount: 4, descriptors: uals.map(ual => ({ ual, assertionVersion: '1', publicTripleCount: 1 })) } as never;
    const held = { has: (ual: string) => ual === 'held' || ual === 'child', elsewhere: 1 };
    const plan = planDurableDataFromHoldings(manifest, held, true, undefined, new Set(['unread']));
    // Only what is missing is fetched, and the count of held assets has the own ones.
    expect(plan).toMatchObject({ kind: 'fetch-missing', held: 2, batches: [[{ ual: 'missing' }]], unchecked: { assets: 1 } });
    expect(describeDurableHoldingsPlan(PARENT, manifest, plan as never))
      .toContain('1 of 4 assets already held, 1 still to be checked; leaving 1 asset(s)');
    expect(planDurableDataFromHoldings(manifest, held, false, undefined, new Set(['unread']))).toEqual({ kind: 'full', held: 2 });
    expect(planDurableDataFromHoldings(manifest, held, true, undefined, new Set(['missing', 'unread']))).toEqual({ kind: 'held', assets: 3 });
  });
});

describe('the rows of a sync round that are stored', () => {
  const meta = (subject: string, predicate: string, object: string): Quad => ({ graph: `${P}/_meta`, subject, predicate, object });
  const names = subGraphRegistrationQuads(PARENT, 'notes');
  const records = [meta('urn:asset:1', `${DKG_NS}assertionGraph`, `${P}/own/a`), meta('urn:asset:2', `${DKG_NS}assertionGraph`, `${C}/a`), ...names];

  it('leave out the graphs, the names and the asset records of another kept context graph', () => {
    const own = [meta('urn:asset:1', 'urn:p', '"x"'), row(`${P}/own`, 'a'), row(`${P}/notes2`, 'b'), { ...row(P, 'c'), subject: C }];
    const other = [meta('urn:asset:2', 'urn:p', '"x"'), row(C, 'd'), row(`${C}/_meta`, 'e'), ...names];
    expect(ownSyncedRows(PARENT, [...own, ...other], records, keeps)).toEqual(own);
    expect(ownSyncedRows(CHILD, other.slice(1, 3), records, keeps)).toEqual(other.slice(1, 3));
    const all = [...own, ...other];
    expect(ownSyncedRows(PARENT, all, records, id => id === PARENT)).toBe(all);
    expect(ownSyncedRows(PARENT, all, records, undefined)).toBe(all);
  });

  it('follow one rule, whether it is asked id by id or with the list of kept ids', () => {
    const kept = [PARENT, CHILD, `${CHILD}/deeper`, `${PARENT}/_private`, `${PARENT}2`, 'other'];
    const agent = { subscribedContextGraphs: new Map([...kept.map(id => [id, { subscribed: true }] as const), [`${PARENT}/seen`, { subscribed: false }]]) };
    const inside = keptContextGraphIdsInside(agent, PARENT);
    expect(inside).toEqual([CHILD, `${CHILD}/deeper`]);
    expect(keptContextGraphIdsInside(agent, 'other')).toEqual([]);
    for (const graph of [P, `${P}/own`, C, `${C}/_meta`, `${C}2`, `${P}/_private/a`, `${C}/deeper/a`, `${P}/seen`, 'urn:x']) {
      expect(graphsOutsideOf(inside)(graph)).toBe(ownsStoredGraph(PARENT, graph, id => kept.includes(id)));
    }
    expect(foreignRecordSubjects(records, q => [q.subject, q.predicate, q.object], graphsOutsideOf(inside))).toEqual(new Set(['urn:asset:2', C]));
  });
});

describe('a list of changes', () => {
  async function apply(records: ChangelogDeltaRecord[], kept: string[]) {
    let cursor: { era: string; seq: number } | undefined;
    const written: string[] = [];
    const lines = (quads: string | undefined, graph: string) => (quads ? [row(graph, quads)] : []);
    const agent = {
      changelogCursors: { get: () => cursor, set: (_peer: string, _cg: string, era: string, seq: number) => { cursor = { era, seq }; } },
      messenger: { sendToPeer: async () => encodeChangelogResponse({ kind: 'delta', era: 'e1', headSeq: 2, nextSeq: 2, records }) },
      node: { stopSignal: null }, log: { info: () => {}, warn: () => {}, debug: () => {} },
      getOrCreateSyncVerifyWorker: () => ({ parseAndFilter: async (quads: string, graph: string) => ({ quads: lines(quads, graph) }) }),
      processDurableBatchInWorker: async (verifiedData: Quad[], verifiedMeta: Quad[]) => ({
        verifiedData, verifiedMeta, verifiedGraphScopedDataGraphs: verifiedData.map(quad => quad.graph), totalFetchedDataQuads: 1,
        totalFetchedMetaQuads: 0, rejectedKcs: 0, emptyResponses: 0, metaOnlyResponses: 0, verifiedPrivateOnlyResponses: 0, dataRejectedMissingMeta: 0 }),
      store: { dropGraph: async (graph: string) => { written.push(`drop ${graph}`); } },
      insertSyncedQuadsAndInvalidateListCache: async (quads: Quad[]) => { written.push(...quads.map(quad => `insert ${quad.graph}`)); },
      resolveCuratorPeerIdsForCg: async () => ({ curatorIsLocal: false, peerIds: [PEER] }),
      runLegacyDurableSyncForContextGraph: async (_ctx: unknown, _peer: string, _cg: string, _left: number, options: { onVerifiedFullSnapshot?: (snapshot: object) => Promise<void> }) => {
        await options.onVerifiedFullSnapshot?.({ metaFetched: true, verifiedMetaGraphs: new Set(), verifiedDataGraphs: new Set() });
        return { complete: true, insertedTriples: 0 };
      },
      subscribedContextGraphs: new Map(kept.map(id => [id, { subscribed: true }])),
    };
    await (DKGAgent.prototype as any).runChangelogSyncForCg.call(agent, createOperationContext('sync'), PEER, PARENT);
    return { written, cursor };
  }
  const own = `${P}/own/_verifiable_memory/a/1`, child = `${C}/_verifiable_memory/a/2`;
  const upserts: ChangelogDeltaRecord[] = [{ seq: 1, graph: own, op: 'upsert', quads: 'own' }, { seq: 2, graph: child, op: 'upsert', quads: 'child' }];

  it('changes the graphs of its context graph, sub-graphs included', async () => {
    const { written, cursor } = await apply(upserts, [PARENT]);
    expect(written).toEqual([own, child].flatMap(graph => [`drop ${graph}`, `insert ${graph}`]));
    expect(cursor).toEqual({ era: 'e1', seq: 2 });
    expect((await apply([{ seq: 2, graph: child, op: 'drop' }], [PARENT])).written).toEqual([`drop ${child}`]);
  });

  it('neither writes nor removes a graph that another kept context graph owns, and is done with it', async () => {
    const { written, cursor } = await apply(upserts, [PARENT, CHILD]);
    expect(written).toEqual([`drop ${own}`, `insert ${own}`]);
    expect(cursor).toEqual({ era: 'e1', seq: 2 });
    const removal = await apply([{ seq: 1, graph: own, op: 'drop' }, { seq: 2, graph: child, op: 'drop' }], [PARENT, CHILD]);
    expect(removal).toEqual({ written: [`drop ${own}`], cursor: { era: 'e1', seq: 2 } });
  });
});

describe('a shared-memory pull stores its own sub-graphs', () => {
  const NOW = new Date().toISOString();
  const share = (base: string, name: string) => [
    ...workspaceOpQuads(PARENT, name, `urn:row:${name}`, `${base}/_shared_memory_meta`, NOW), row(`${base}/_shared_memory`, name)];
  const served = [...share(`${P}/own`, 'own'), ...share(C, 'child')];

  async function pull(keepsChild: boolean, registered: boolean, kind: 'public' | 'private') {
    const store = new OxigraphStore();
    const agent = await DKGAgent.create({ name: 'SharedMemoryNames', listenHost: '127.0.0.1', listenPort: 0, chainAdapter: new MockChainAdapter(), store });
    try {
      const internal = agent as any;
      for (const id of keepsChild ? [PARENT, CHILD] : [PARENT]) internal.subscribedContextGraphs.set(id, { subscribed: true, synced: true });
      if (registered) await store.insert(subGraphRegistrationQuads(PARENT, 'notes'));
      vi.spyOn(internal, 'fetchSyncPages').mockImplementation(async (...args: unknown[]) => {
        const quads = served.filter(quad => quad.graph.endsWith('/_shared_memory_meta') === (args[4] === 'meta'));
        return { quads, bytesReceived: 1, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: `names:${args[4]}`, completed: true, timedOut: false };
      });
      const executor = internal.createSwmTargetExecutorSessionV1();
      if (kind === 'private') await executor.recoverPrivateTarget({ remotePeerId: PEER, contextGraphId: PARENT });
      else await executor.syncPublicTarget({ ctx: createOperationContext('sync'), remotePeerId: PEER, contextGraphId: PARENT, remainingContextGraphs: 1, mode: { kind: 'ordinary' } });
      const count = async (base: string) => await store.countQuads(`${base}/_shared_memory`) + await store.countQuads(`${base}/_shared_memory_meta`);
      return { own: await count(`${P}/own`), child: await count(C) };
    } finally { await store.close(); }
  }

  it.each([['public', false], ['public', true], ['private', false], ['private', true]] as const)(
    'and leaves out the name of another kept context graph (%s, name registered: %s)', async (kind, registered) => {
      const plain = await pull(false, registered, kind);
      expect(plain.own).toBeGreaterThan(1);
      expect(plain.child).toBeGreaterThan(1);
      const kept = await pull(true, registered, kind);
      expect(kept).toEqual({ own: plain.own, child: 0 });
    }, 60_000);
});
