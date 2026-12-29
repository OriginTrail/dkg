import { describe, expect, it, vi } from 'vitest';
import {
  MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import type { SyncRequestEnvelope } from '../src/sync/auth/request-build.js';
import { MemorySyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import { didSyncPeerRespond, isSyncBackoffWorthyError } from '../src/sync/error-tags.js';
import { fetchSyncPages } from '../src/sync/requester/page-fetch.js';
import { recordSharedMemorySyncError } from '../src/sync/requester/shared-memory-error-accounting.js';
import { emptySharedMemorySyncResult } from '../src/sync/shared-memory-diagnostics.js';
import { PLAN_REBUILDS_PER_READ } from '../src/sync/responder/changed-plan.js';
import { DKG_NS, linesFromNquads, registerTestSyncHandler, workspaceOpQuads } from './_helpers/sync-responder.js';

const row = (graph: string, name: string): Quad => ({
  graph, subject: `urn:row:${name}`, predicate: 'urn:value', object: `"${name}"`,
});

/** Runs `write` right after each of the serving node's reads named `source`, `times` times at most. */
function writeAfter(store: OxigraphStore, source: string, write: (n: number) => Promise<void>, times = 1) {
  const asked: string[] = [];
  let writes = 0;
  const observe = async <T>(result: Promise<T>, name: string | undefined): Promise<T> => {
    const value = await result;
    if (name?.startsWith('sync.responder.')) asked.push(name.slice('sync.responder.'.length));
    if (writes < times && name === `sync.responder.${source}`) { writes += 1; await write(writes); }
    return value;
  };
  const query = store.query.bind(store), count = store.countQuads.bind(store);
  vi.spyOn(store, 'query').mockImplementation((sparql, options) => observe(query(sparql, options), options?.source));
  vi.spyOn(store, 'countQuads').mockImplementation((graph, options?: { source?: string }) =>
    observe(count(graph), options?.source));
  return { asked, stop: () => { times = 0; } };
}

const CG = 'plan-after-write';
const durable = { contextGraphId: CG, includeSharedMemory: false, phase: 'data', limit: 500, syncSessionId: 'one' } as const;

function asset(index: number, rows: number): { count: Quad; graph: string; meta: Quad[]; payload: Quad[] } {
  const ual = `did:dkg:hardhat:31337/0x00000000000000000000000000000000000000ab/${index}`;
  const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1));
  const payload = Array.from({ length: rows }, (_, i) => row(graph, `${index}-${i}`));
  const meta = generateGraphKnowledgeAssetMetadata({
    ual, contextGraphId: CG, assertionGraph: graph, assertionVersion: '1',
    merkleRoot: computeFlatKCRootV10(payload, []), publisherPeerId: 'publisher', accessPolicy: 'public',
    timestamp: new Date(0), publicTripleCount: rows, privateTripleCount: 0,
  }, { status: 'confirmed', confirmation: { kind: 'transaction', provenance: {
    txHash: `0x${'11'.repeat(32)}`, batchId: BigInt(index), blockNumber: 1, blockTimestamp: 0,
    publisherAddress: '0x00000000000000000000000000000000000000ab', chainId: '31337',
  } } });
  return { count: meta.find(quad => quad.predicate === `${DKG_NS}publicTripleCount`)!, graph, meta, payload };
}

const SWM_META = `did:dkg:context-graph:${CG}/_shared_memory_meta`;
const PLAIN = `did:dkg:context-graph:${CG}`;
const HOUR = 60 * 60_000;
const share = (id: string) => workspaceOpQuads(CG, id, `urn:root:${id}`, SWM_META, new Date().toISOString());

/** The ways a graph's rows are planned: counted, taken from the asset's description, counted per subject. */
const lanes = [{
  name: 'a graph of its own such as `agents`', planned: 'countExactGraphRows',
  request: { ...durable, offset: 0 },
  items: () => ['1', '2', '3'].map(name => [row(PLAIN, name)]),
  grown: (n: number) => ({ add: [row(PLAIN, `more-${n}`)], remove: [] as Quad[] }),
  another: (n: number) => [row(PLAIN, `another-${n}`)],
}, {
  name: 'the published assets of a context graph', planned: 'readGraphScopedVmManifest',
  request: { ...durable, offset: 0 },
  items: () => [1, 2, 3].map(index => { const { meta, payload } = asset(index, 3); return [...payload, ...meta]; }),
  grown: (n: number) => {
    const { count, graph } = asset(1, 3);
    const counted = (rows: number) => ({ ...count, object: count.object.replace(/\d+/, String(rows)) });
    return { add: [row(graph, `more-${n}`), counted(3 + n)], remove: [counted(2 + n)] };
  },
  another: (n: number) => { const { meta, payload } = asset(10 + n, 3); return [...payload, ...meta]; },
}, {
  name: 'the shared-memory metadata of a context graph', planned: 'countFreshSwmMetaSubjectRows',
  request: { ...durable, includeSharedMemory: true, phase: 'meta', offset: 0 },
  items: () => ['1', '2', '3'].map(share),
  grown: (n: number) => ({
    add: [{ graph: SWM_META, subject: share('1')[0]!.subject, predicate: `${DKG_NS}note${n}`, object: '"later"' }],
    remove: [] as Quad[],
  }),
  another: (n: number) => share(`another-${n}`),
}] as const;

const isServed = (quad: Quad) => !quad.graph.endsWith(`${CG}/_meta`);

async function openLane(lane: typeof lanes[number]) {
  const store = new OxigraphStore();
  const items = lane.items();
  await store.insert(items.flat());
  const log: string[] = [];
  const peer = registerTestSyncHandler(store, {
    sharedMemoryTtlMs: HOUR, logDebug: (_ctx, message) => { log.push(message); },
  });
  return {
    store, items, log,
    rows: async () => linesFromNquads(await peer.invoke({ ...lane.request })).length,
    held: async () => {
      const graphs = new Set((await store.listGraphs()).filter(graph => !graph.endsWith(`${CG}/_meta`)));
      let rows = 0;
      for (const graph of graphs) rows += await OxigraphStore.prototype.countQuads.call(store, graph);
      return rows;
    },
  };
}

describe.each(lanes)('$name, written to between the count and the read of its rows', (lane) => {
  it.each([['once', 1], ['twice in a row', 2]])('is served whole when rows are added %s', async (_, times) => {
    const { store, rows, held } = await openLane(lane);
    writeAfter(store, lane.planned, async n => {
      const { add, remove } = lane.grown(n);
      await store.insert(add); if (remove.length) await store.delete(remove);
    }, times);
    try {
      const served = await rows();
      expect(served).toBe(await held());
      expect(await rows()).toBe(served);
    } finally { await store.close(); }
  });

  it.each([['once', 1], ['twice in a row', 2]])('is served without the rows that were removed %s', async (_, times) => {
    const { store, items, rows, held } = await openLane(lane);
    const all = items.flat().filter(isServed).length;
    writeAfter(store, lane.planned, n => store.delete(items[n - 1]!), times);
    try {
      const served = await rows();
      expect(served).toBe(await held());
      expect(served).toBeLessThan(all);
    } finally { await store.close(); }
  });

  it('is served while something new is added to it all the time', async () => {
    const { store, items, rows } = await openLane(lane);
    writeAfter(store, lane.planned, n => store.insert(lane.another(n)), Infinity);
    try {
      expect(await rows()).toBeGreaterThanOrEqual(items.flat().filter(isServed).length);
    } finally { await store.close(); }
  });

  it('names the graph, both numbers and the outcome in one line of the log', async () => {
    const { store, items, log, rows } = await openLane(lane);
    writeAfter(store, lane.planned, () => store.delete(items[0]!));
    try {
      await rows();
      const lines = log.filter(line => line.includes('plan changed'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^Sync responder plan changed graph=did:dkg:\S+ expected=\d+ found=\d+ outcome=served-with-new-plan$/);
    } finally { await store.close(); }
  });
});

describe.each(lanes.slice(1))('$name, of which one part changes at every count', (lane) => {
  it('is never served in part, costs a bounded number of plans per request, and is whole on the next pull after', async () => {
    const { store, log, rows, held } = await openLane(lane);
    const { asked, stop } = writeAfter(store, lane.planned, async n => {
      const { add, remove } = lane.grown(n);
      await store.insert(add); if (remove.length) await store.delete(remove);
    }, Infinity);
    try {
      for (let pull = 1; pull <= 2; pull += 1) {
        await expect(rows()).rejects.toThrow('plan changed while reading');
        expect(asked.filter(name => name === lane.planned)).toHaveLength(pull * (1 + PLAN_REBUILDS_PER_READ));
      }
      expect(log.filter(line => line.includes('outcome=refused-still-changing'))).toHaveLength(2);
      stop();
      expect(await rows()).toBe(await held());
    } finally { await store.close(); }
  });
});

describe('a graph that is written to between the count and the read of its rows', () => {
  it('does not hold back the shared memory of a context graph', async () => {
    const store = new OxigraphStore();
    const graph = `did:dkg:context-graph:${CG}/_shared_memory`;
    await store.insert([row(graph, 'a')]);
    writeAfter(store, 'countExactGraphRows', () => store.insert([row(graph, 'b')]));
    const peer = registerTestSyncHandler(store, { sharedMemoryTtlMs: 0 });
    try {
      expect(linesFromNquads(await peer.invoke({ ...durable, includeSharedMemory: true, offset: 0 }))).toHaveLength(2);
    } finally { await store.close(); }
  });

  it('ends the session of a peer that has pages of the older plan, which then starts over', async () => {
    const store = new OxigraphStore();
    const graph = `did:dkg:context-graph:${CG}`;
    await store.insert(['a', 'b', 'c', 'd'].map(name => row(graph, name)));
    const peer = registerTestSyncHandler(store, {
      snapshotBudget: { maxRows: 100, maxBytesEstimate: 1_000_000, maxSnapshotRows: 1, maxSnapshotBytesEstimate: 1_000_000 },
    });
    const page = async (offset: number) =>
      linesFromNquads(await peer.invoke({ ...durable, limit: 2, offset } satisfies SyncRequestEnvelope));
    try {
      expect(await page(0)).toHaveLength(2);
      await store.insert([row(graph, 'e')]);
      await expect(page(2)).rejects.toThrow('plan changed while paging');
      await expect(page(2)).rejects.toThrow(/sync session.*expired/i);
      expect([...await page(0), ...await page(2), ...await page(4)]).toHaveLength(5);
      expect(await page(5)).toEqual([]);
    } finally { await store.close(); }
  });
});

describe('what a plan costs', () => {
  it('counts and reads a graph once when nothing is written meanwhile', async () => {
    const store = new OxigraphStore();
    await store.insert([row(`did:dkg:context-graph:${CG}`, 'a')]);
    const { asked } = writeAfter(store, 'none', async () => {});
    const peer = registerTestSyncHandler(store);
    try {
      expect(linesFromNquads(await peer.invoke({ ...durable, offset: 0 }))).toHaveLength(1);
      expect(await peer.invoke({ ...durable, offset: 1 })).toBe('');
      expect(asked.filter(name => /count|readExactGraph/.test(name))).toEqual(['countExactGraphRows', 'readExactGraphSnapshot']);
      expect(asked.filter(name => name === 'readGraphScopedVmManifest')).toHaveLength(1);
    } finally { await store.close(); }
  });

  it('is paid once per request for an asset whose rows stay incomplete, and the asset is served as soon as they are there', async () => {
    const store = new OxigraphStore();
    const short = asset(1, 3);
    await store.insert([...short.meta, ...short.payload.slice(1)]);
    const { asked } = writeAfter(store, 'none', async () => {});
    const peer = registerTestSyncHandler(store);
    const manifests = () => asked.filter(name => name === 'readGraphScopedVmManifest').length;
    try {
      for (const plans of [2, 3, 4]) {
        await expect(peer.invoke({ ...durable, offset: 0 })).rejects.toThrow('expected 3 rows, found 2');
        expect(manifests()).toBe(plans);
      }
      await store.insert([short.payload[0]!]);
      expect(linesFromNquads(await peer.invoke({ ...durable, offset: 0 }))).toHaveLength(3);
    } finally { await store.close(); }
  });

  it('never delays an update whose rows are written first and whose description follows', async () => {
    const store = new OxigraphStore();
    const updated = asset(1, 3);
    await store.insert([...updated.meta, ...updated.payload, row(updated.graph, 'later')]);
    const peer = registerTestSyncHandler(store);
    const pull = async () => linesFromNquads(await peer.invoke({ ...durable, offset: 0 }));
    try {
      await expect(pull()).rejects.toThrow('expected 3 rows, found 4');
      await store.delete([updated.count]);
      await store.insert([{ ...updated.count, object: updated.count.object.replace(/\d+/, '4') }]);
      expect(await pull()).toHaveLength(4);
    } finally { await store.close(); }
  });
});

describe('a node that asks a peer which keeps the plan of a session', () => {
  const answers = [
    'Sync exact-graph plan changed while reading did:dkg:context-graph:closed-beta: expected 26 rows, found 27',
    'Shared-memory meta sync plan changed while reading urn:g: expected 5 rows for subject urn:s, found 0',
  ];

  function askingNode(answer: (session: string, sessions: readonly string[]) => string | undefined, attempts: number) {
    const requests: Array<{ session: string; limit: number }> = [];
    const checkpointStore = new MemorySyncCheckpointStore();
    const pull = () => fetchSyncPages({
      ctx: { kind: 'system', id: 'plan', startedAt: Date.now() } as never,
      remotePeerId: 'older-peer', contextGraphId: CG, includeSharedMemory: false, phase: 'data',
      graphUri: 'urn:g', deadline: Date.now() + 20_000, syncPageTimeoutMs: 5_000, syncRouterAttempts: 1,
      syncPageRetryAttempts: attempts, syncPageSize: 8192, syncDeniedResponse: '#DENIED', debugSyncProgress: false,
      protocolSync: '/test/sync', checkpointStore, forceFreshSession: false,
      buildSyncRequest: async (_cg, offset, limit, _swm, _peer, _phase, _ref, _batch, session) => {
        requests.push({ session: session!, limit });
        return new TextEncoder().encode(JSON.stringify({ offset, session }));
      },
      send: async (_peer, _protocol, bytes) => {
        const { offset, session } = JSON.parse(new TextDecoder().decode(bytes));
        const refusal = answer(session, [...new Set(requests.map(request => request.session))]);
        if (refusal) throw new Error(refusal);
        return new TextEncoder().encode(offset === 0 ? 'urn:a' : '');
      },
      parseAndFilter: async text => ({ quads: text ? [row('urn:g', 'a')] : [], totalQuads: text ? 1 : 0 }),
      logWarn: () => {}, logInfo: () => {}, logDebug: () => {},
    });
    return { pull, requests };
  }

  it.each(answers)('gets the rows with a new session in the same pull (%s)', async (answer) => {
    const { pull, requests } = askingNode((session, sessions) => session === sessions[0] ? answer : undefined, 3);
    expect(await pull()).toMatchObject({ completed: true, nextOffset: 1 });
    expect(requests[1]!.session).not.toBe(requests[0]!.session);
    // The answer says nothing about how large a page may be.
    expect(requests[1]!.limit).toBe(requests[0]!.limit);
  });

  it('asks a second time under one new session only while the difference stays the same', async () => {
    const { pull, requests } = askingNode(() => answers[0], 3);
    await expect(pull()).rejects.toThrow('plan changed');
    expect(requests).toHaveLength(3);
    expect(new Set(requests.map(request => request.session)).size).toBe(2);
  }, 20_000);

  it.each(answers)('starts its next pull with a session of its own (%s)', async (answer) => {
    const { pull, requests } = askingNode((session, sessions) => session === sessions[0] ? answer : undefined, 1);
    await expect(pull()).rejects.toThrow(answer);
    expect(await pull()).toMatchObject({ completed: true, nextOffset: 1 });
    expect(requests[1]!.session).not.toBe(requests[0]!.session);
  });

  it.each(answers)('counts the graph as not received and does not pause the peer (%s)', async (answer) => {
    const { pull } = askingNode(() => answer, 1);
    const error = await pull().then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(didSyncPeerRespond(error)).toBe(true);
    expect(isSyncBackoffWorthyError(error)).toBe(false);
    const round = emptySharedMemorySyncResult();
    expect(recordSharedMemorySyncError(round, error)).toBe(false);
    expect(round).toMatchObject({ failedPhases: 1, failedPeers: 0 });
    expect(round.backoffWorthyFailures ?? 0).toBe(0);
  });
});

describe('a node that reads a graph in pages while the peer stores more of it', () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];

  /** Pulls the rows of `names` in pages of two from a peer that keeps only its plan, not the rows. */
  async function pagedPull(attempts: number, writeBefore: number, added: string) {
    const store = new OxigraphStore();
    await store.insert(names.map(name => row(PLAIN, name)));
    const peer = registerTestSyncHandler(store, { snapshotBudget: {
      maxRows: 100, maxBytesEstimate: 1_000_000, maxSnapshotRows: 1, maxSnapshotBytesEstimate: 1_000_000,
    } });
    const checkpointStore = new MemorySyncCheckpointStore();
    const asked: Array<{ offset: number; session: string }> = [];
    let written = false;
    const pull = () => fetchSyncPages({
      ctx: { kind: 'system', id: 'plan', startedAt: Date.now() } as never,
      remotePeerId: 'peer', contextGraphId: CG, includeSharedMemory: false, phase: 'data',
      graphUri: PLAIN, deadline: Date.now() + 20_000, syncPageTimeoutMs: 5_000, syncRouterAttempts: 1,
      syncPageRetryAttempts: attempts, syncPageSize: 2, syncDeniedResponse: '#DENIED', debugSyncProgress: false,
      protocolSync: '/test/sync', checkpointStore, forceFreshSession: false,
      buildSyncRequest: async (_cg, offset, limit, _swm, _peer, phase, _ref, _batch, session) =>
        new TextEncoder().encode(JSON.stringify({
          contextGraphId: CG, includeSharedMemory: false, phase, offset, limit: Math.min(limit, 2), syncSessionId: session,
        })),
      send: async (_peer, _protocol, bytes) => {
        const request = JSON.parse(new TextDecoder().decode(bytes));
        asked.push({ offset: request.offset, session: request.syncSessionId });
        if (request.offset === writeBefore && !written) { written = true; await store.insert([row(PLAIN, added)]); }
        return new TextEncoder().encode(await peer.invoke(request));
      },
      parseAndFilter: async text => {
        const quads = linesFromNquads(text).map(line => row(PLAIN, /"([^"]*)"/.exec(line)![1]!));
        return { quads, totalQuads: quads.length };
      },
      logWarn: () => {}, logInfo: () => {}, logDebug: () => {},
    });
    return { store, pull, asked };
  }
  const served = (quads: readonly Quad[]) => quads.map(quad => quad.object.replaceAll('"', ''));

  it.each([1, 3])('ends the round at once with the rows it has, not as timed out (%s attempts per page)', async (attempts) => {
    const { store, pull, asked } = await pagedPull(attempts, 2, 'g');
    try {
      const round = await pull();
      expect(round).toMatchObject({ completed: false, timedOut: false, planChanged: true });
      const got = served(round.quads);
      expect(got.length).toBeGreaterThan(0);
      expect(got).toEqual(names.slice(0, got.length));
      // Every page was asked for once, the refused one too.
      const pages = asked.length;
      expect(asked.map(({ offset }) => offset)).toEqual([0, 2, 4, 6].slice(0, pages));
      expect(pages).toBe(got.length / 2 + 1);
      const next = await pull();
      expect(next.completed).toBe(true);
      expect(new Set(asked.slice(pages).map(({ session }) => session))).not.toContain(asked[0]!.session);
    } finally { await store.close(); }
  }, 30_000);

  it.each(['A0', 'bb', 'z'])('never completes a round with the rows of two plans when %s is added at any page', async (added) => {
    for (const writeBefore of [0, 2, 4, 6]) {
      const { store, pull } = await pagedPull(3, writeBefore, added);
      try {
        const round = await pull();
        const got = served(round.quads);
        expect(new Set(got).size).toBe(got.length);
        if (round.completed) expect([names.join(), [...names, added].sort().join()]).toContain(got.join());
      } finally { await store.close(); }
    }
  }, 30_000);
});
