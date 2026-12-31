import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOperationContext, contextGraphSharedMemoryUri } from '@origintrail-official/dkg-core';
import { generateSubGraphRegistration, hasSubGraphRegistration } from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore } from '@origintrail-official/dkg-storage';
import { registerPeerSubGraphs } from '../src/peer-sub-graph-registration.js';
import { SyncedSubGraphRegistration } from '../src/sync/requester/synced-sub-graph-registration.js';

const CG = 'learned-registration';
const SUB = 'notes';
const found = [{ name: SUB, createdBy: 'peer', createdAt: new Date(0) }];
const ctx = createOperationContext('sync');
const stores: OxigraphStore[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(stores.splice(0).map(store => store.close())); });
function fixture() {
  const store = new OxigraphStore(); stores.push(store);
  return { store, writeLocks: new Map<string, Promise<void>>(),
    contextGraphMetaProjection: { markDirty: vi.fn() }, log: { info: vi.fn(), warn: vi.fn() } };
}

describe('learned sub-graph registration ordering', () => {
  it('does not publish registration before graph creation succeeds, and retries a partial creation', async () => {
    const f = fixture();
    const manager = new GraphManager(f.store);
    const missing = manager.subGraphMetaUri(CG, SUB);
    const create = f.store.createGraph.bind(f.store);
    let fail = true;
    const creation = vi.spyOn(f.store, 'createGraph').mockImplementation(async graph => {
      if (fail && graph === missing) throw new Error('graph creation refused');
      return create(graph);
    });
    await expect(registerPeerSubGraphs(f, CG, found, 'peer', ctx)).rejects.toThrow('graph creation refused');
    await expect(hasSubGraphRegistration(f.store, CG, SUB)).resolves.toBe(false);
    expect(f.contextGraphMetaProjection.markDirty).not.toHaveBeenCalled();
    fail = false;
    creation.mockClear();
    await expect(registerPeerSubGraphs(f, CG, found, 'peer', ctx)).resolves.toEqual([SUB]);
    // Oxigraph creates empty graphs implicitly; observe adapter creation requests.
    expect(creation).toHaveBeenCalledWith(missing);
    expect(creation).toHaveBeenCalledWith(manager.subGraphPrivateUri(CG, SUB));
    await expect(hasSubGraphRegistration(f.store, CG, SUB)).resolves.toBe(true);
    expect(f.contextGraphMetaProjection.markDirty).toHaveBeenCalledExactlyOnceWith(CG);
  });

  it('repairs missing graphs for an older registration without changing its creator or emitting a new registration', async () => {
    const f = fixture();
    const original = generateSubGraphRegistration({ contextGraphId: CG, subGraphName: SUB, createdBy: 'original', timestamp: new Date(0) });
    await f.store.insert(original);
    const graph = new GraphManager(f.store).subGraphPrivateUri(CG, SUB);
    const creation = vi.spyOn(f.store, 'createGraph');
    await expect(registerPeerSubGraphs(f, CG, found, 'peer', ctx)).resolves.toEqual([]);
    expect(creation).toHaveBeenCalledWith(graph);
    const actual = await f.store.query(`SELECT ?creator WHERE { GRAPH <${original[0].graph}> { <${original[0].subject}> <http://dkg.io/ontology/createdBy> ?creator } }`);
    expect(actual).toMatchObject({ type: 'bindings', bindings: [{ creator: 'did:dkg:agent:original' }] });
    expect(f.contextGraphMetaProjection.markDirty).not.toHaveBeenCalled();
  });

  it('serializes peer and sync discovery under the same registration lock', async () => {
    const f = fixture();
    const graph = new GraphManager(f.store).subGraphMetaUri(CG, SUB);
    const create = f.store.createGraph.bind(f.store);
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(done => { entered = done; });
    const held = new Promise<void>(done => { release = done; });
    vi.spyOn(f.store, 'createGraph').mockImplementation(async name => {
      if (name === graph) { entered(); await held; }
      return create(name);
    });
    const peer = registerPeerSubGraphs(f, CG, found, 'peer', ctx);
    await waiting;
    const sync = new SyncedSubGraphRegistration({ ...f, admittedNames: async () => [], isKnownChildContextGraph: async () => false });
    const synced = sync.registerFor(CG, [{ graph: contextGraphSharedMemoryUri(CG, SUB), subject: 'urn:note', predicate: 'urn:name', object: '"hello"' }]);
    let results: string[][] = [];
    try {
      await expect(hasSubGraphRegistration(f.store, CG, SUB)).resolves.toBe(false);
    } finally { release(); results = await Promise.all([peer, synced]); }
    expect(results).toEqual([[SUB], []]);
    expect(f.writeLocks.size).toBe(0);
  });
});
