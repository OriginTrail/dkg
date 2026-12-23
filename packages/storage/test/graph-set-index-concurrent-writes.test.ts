import { describe, expect, it } from 'vitest';
import {
  GraphSetIndexStore, OxigraphStore, PreparedSubjectProjection,
  type GraphSetIndexStoreOptions, type Quad, type QueryOptions,
} from '../src/index.js';
import { ATOMIC_GRAPH_REPLACE_STAGING_PREFIX } from '../src/atomic-graph-replace.js';
import type { GraphSetDiagnosticEvent } from '../src/graph-set-index-types.js';
import { STORE_OPERATION_OUTCOME_TAG, type StoreOperation } from '../src/store-operation-outcome.js';
import { ControlledProbeStore, q } from './graph-set-index-store-harness.js';
import { SEAL, authorCommitInput, seedOldState } from './rfc64-author-commit-cas-harness.js';

const SHARED = 'did:dkg:context-graph:concurrent/_shared_memory_meta';

async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/** A hook that says when a request reached it, and keeps the request there until it is let go. */
function pause(): { park: () => Promise<void>; reached: Promise<void>; release: () => void } {
  let arrive!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { park: () => { arrive(); return released; }, reached, release };
}

/** Each kind of request reads the store only after its `before` hook, and answers only after its `after` hook. */
class OvertakenListingStore extends OxigraphStore {
  listings = 0;
  presenceReads = 0;
  presenceReadsAtOnce = 0;
  failPresence = false;
  beforeListing: () => Promise<void> = async () => {};
  afterListing: () => Promise<void> = async () => {};
  beforePresence: (graph: string) => Promise<void> = async () => {};
  afterPresence: () => Promise<void> = async () => {};
  beforeInsert: () => Promise<void> = async () => {};
  afterInsert: () => Promise<void> = async () => {};
  afterDrop: () => Promise<void> = async () => {};
  afterUpdate: () => Promise<void> = async () => {};
  private presenceReadsInFlight = 0;

  override async insert(quads: Quad[], options?: QueryOptions): Promise<void> {
    await this.beforeInsert();
    await super.insert(quads, options);
    await this.afterInsert();
  }

  override async update(sparql: string, options?: QueryOptions): Promise<void> {
    await super.update(sparql, options);
    await this.afterUpdate();
  }

  override async dropGraph(graph: string, options?: QueryOptions): Promise<void> {
    await super.dropGraph(graph, options);
    await this.afterDrop();
  }

  override async listGraphs(options?: QueryOptions): Promise<string[]> {
    this.listings++;
    await this.beforeListing();
    const graphs = await super.listGraphs(options);
    await this.afterListing();
    return graphs;
  }

  override async hasGraph(graph: string, options?: QueryOptions): Promise<boolean> {
    this.presenceReads++;
    this.presenceReadsAtOnce = Math.max(this.presenceReadsAtOnce, ++this.presenceReadsInFlight);
    const { afterPresence } = this;
    try {
      await this.beforePresence(graph);
      if (this.failPresence) throw new Error('presence read failed');
      const present = await super.hasGraph(graph, options);
      await afterPresence();
      return present;
    } finally {
      this.presenceReadsInFlight--;
    }
  }

  /** What the store holds now, read past the index and the count. */
  async held(): Promise<string[]> { return (await super.listGraphs()).sort(); }
}

function notStarted(storeOperation: StoreOperation): Error {
  return Object.assign(new Error('not started'), { storeOperationOutcomeTag: STORE_OPERATION_OUTCOME_TAG, storeOperation, outcome: 'not_started' });
}

/** Every write that names its graphs, run while a full listing is in flight. */
const SCOPED_WRITES: ReadonlyArray<readonly [string, (store: GraphSetIndexStore) => Promise<unknown>]> = [
  ['insert', (store) => store.insert([q('urn:created'), q(SHARED, 'urn:more')])],
  ['delete', (store) => store.delete([q('urn:emptied')])],
  ['deleteByPattern', (store) => store.deleteByPattern({ graph: 'urn:emptied', subject: 'urn:s' })],
  ['deleteByPatternWithoutCount', (store) => store.deleteByPatternWithoutCount({ graph: 'urn:emptied', subject: 'urn:s' })],
  ['deleteBySubjectPrefix', (store) => store.deleteBySubjectPrefix('urn:emptied', 'urn:')],
  ['dropGraph', (store) => store.dropGraph('urn:emptied')],
  ['replaceGraph', (store) => store.replaceGraph('urn:created', [q('urn:created')])],
  ['replaceGraph with nothing', (store) => store.replaceGraph('urn:emptied', [])],
  ['replaceSubject', (store) => store.replaceSubject('urn:emptied', 'urn:s', [])],
  ['replaceSubjectAndInsert', (store) => store.replaceSubjectAndInsert('urn:created', 'urn:s', [q('urn:created')], [q('urn:created', 'urn:other')])],
  ['replaceGraphAndSubject', (store) => store.replaceGraphAndSubject('urn:created', [q('urn:created')], SHARED, 'urn:asset', [q(SHARED, 'urn:asset')])],
  ['replaceAssetGroup', (store) => store.replaceAssetGroup([{
    graphUri: 'urn:created', graphQuads: [q('urn:created')], metaGraphUri: SHARED, metadataSubject: 'urn:asset', metadataQuads: [q(SHARED, 'urn:asset')],
  }])],
  ['replaceSubjectProjection', (store) => store.replaceSubjectProjection(
    new PreparedSubjectProjection({ graph: 'urn:emptied', root: 'urn:s', keepPredicates: [] }, []))],
  ['rfc64AuthorCommitCasV1', async (store) => expect(await store.rfc64AuthorCommitCasV1(
    authorCommitInput({ authorSealGraph: 'urn:created', authorSealQuads: [q('urn:created', SEAL)] }))).toBe('committed')],
  ['update that creates and empties', (store) => store.update(
    'INSERT DATA { GRAPH <urn:created> { <urn:s> <urn:p> "v" } }; DELETE WHERE { GRAPH <urn:emptied> { ?s ?p ?o } }',
    { touchedGraphs: ['urn:created', 'urn:emptied'] })],
  ['update that matches nothing', (store) => store.update(
    'DELETE { GRAPH <urn:absent> { ?s ?p ?o } } INSERT { GRAPH <urn:absent> { ?s ?p "x" } } WHERE { GRAPH <urn:absent> { ?s ?p ?o } }',
    { touchedGraphs: ['urn:absent'] })],
];

async function overtakenIndex(when: 'before' | 'after') {
  const inner = new OvertakenListingStore();
  await inner.insert([q('urn:kept'), q('urn:emptied'), q(SHARED)]);
  await seedOldState(inner);
  const clock = { now: 0 };
  const store = new GraphSetIndexStore(inner, { revalidateMs: 100, now: () => clock.now });
  const hold = pause();
  const arm = () => { if (when === 'before') inner.beforeListing = hold.park; else inner.afterListing = hold.park; };
  return { inner, clock, store, hold, arm };
}

describe('a full listing that writes overtake', () => {
  describe.each(['before', 'after'] as const)('write finished %s the store read the list', (when) => {
    describe.each(['seed', 'revalidate', 'rebuild'] as const)('%s', (kind) => {
      it.each(SCOPED_WRITES)('%s: the listing is used, with the write in it', async (_name, write) => {
        const { inner, clock, store, hold, arm } = await overtakenIndex(when);
        if (kind !== 'seed') {
          await store.listGraphs();
          clock.now = 1_000;
        }
        if (kind === 'rebuild') await store.update('INSERT DATA { GRAPH <urn:opaque> { <urn:s> <urn:p> "v" } }');
        const before = inner.listings;
        arm();
        const reading = store.listGraphs();
        await hold.reached;
        await write(store);
        hold.release();
        expect((await reading).sort()).toEqual(await inner.held());
        expect(inner.listings - before).toBe(1);
        expect((await store.listGraphs()).sort()).toEqual(await inner.held());
        expect(inner.listings - before).toBe(1);
      });
    });
  });

  it('is published although scoped writes never stop finishing', async () => {
    const { inner, clock, store, hold, arm } = await overtakenIndex('after');
    await store.listGraphs();
    clock.now = 1_000;
    arm();
    let writing = true;
    let written = 0;
    const writer = (async () => {
      while (writing) { await store.insert([q(`urn:asset:${written++}`)]); await turns(1); }
    })();
    const reading = store.listGraphs();
    await hold.reached;
    await turns(20);
    hold.release();
    await reading;
    writing = false;
    await writer;
    expect(written).toBeGreaterThan(10);
    expect(inner.listings).toBe(2);
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
  });

  it('is repeated when a write names no graph, or its effect could not be read', async () => {
    for (const write of ['opaque', 'unreadable'] as const) {
      const { inner, store, hold, arm } = await overtakenIndex('after');
      arm();
      const reading = store.listGraphs();
      await hold.reached;
      if (write === 'opaque') {
        await store.update('DELETE WHERE { GRAPH <urn:emptied> { ?s ?p ?o } }');
      } else {
        inner.failPresence = true;
        await store.delete([q('urn:emptied')]);
        inner.failPresence = false;
      }
      hold.release();
      expect((await reading).sort()).toEqual(await inner.held());
      expect(inner.listings).toBe(2);
    }
  });

  it('is repeated when an answer laid over it may be older than a write whose effect could not be read', async () => {
    const inner = new OvertakenListingStore();
    await inner.insert([q(SHARED), q(SHARED, 'urn:job')]);
    const clock = { now: 0 };
    const store = new GraphSetIndexStore(inner, { revalidateMs: 100, now: () => clock.now });
    await store.listGraphs();
    // The first delete finds the graph present, but the answer is late. The second one then empties the graph.
    const [present, unread, listed] = [pause(), pause(), pause()];
    inner.afterPresence = present.park;
    const keeping = store.delete([q(SHARED, 'urn:job')]);
    await present.reached;
    inner.beforePresence = unread.park;
    const emptying = store.delete([q(SHARED)]);
    await unread.reached;
    // Both deletes are in the store before the listing starts, so it is right without any answer.
    clock.now = 1_000;
    inner.afterListing = listed.park;
    const reading = store.listGraphs();
    await listed.reached;
    present.release();
    await keeping;
    inner.failPresence = true;
    unread.release();
    await emptying;
    listed.release();
    expect(await reading).toEqual([]);
    expect(await store.listGraphs()).toEqual([]);
  });

  it('takes no answer that is older than a write whose effect could not be read before it', async () => {
    const inner = new OvertakenListingStore();
    await inner.insert([q(SHARED), q(SHARED, 'urn:job')]);
    const store = new GraphSetIndexStore(inner);
    await store.listGraphs();
    // The first delete finds the graph present, but the answer is late. The second one empties the graph.
    const [present, listed] = [pause(), pause()];
    inner.afterPresence = present.park;
    const keeping = store.delete([q(SHARED, 'urn:job')]);
    await present.reached;
    inner.failPresence = true;
    await store.delete([q(SHARED)]);
    inner.failPresence = false;
    inner.afterPresence = async () => {};
    inner.afterListing = listed.park;
    const reading = store.listGraphs();
    await listed.reached;
    present.release();
    await keeping;
    listed.release();
    expect(await reading).toEqual([]);
    expect(await store.listGraphs()).toEqual([]);
  });

  describe('next to a write whose answer is lost after the commit', () => {
    const LOST = 'the answer was lost after the commit';
    const lose = async () => { throw new Error(LOST); };

    it.each<[string, (store: GraphSetIndexStore) => Promise<unknown>]>([
      ['an insert', (store) => store.insert([q('urn:emptied')])],
      ['an update', (store) => store.update('INSERT DATA { GRAPH <urn:emptied> { <urn:s> <urn:p> "v" } }', { touchedGraphs: ['urn:emptied'] })],
    ])('is repeated when %s may have refilled a graph that was found empty', async (_name, refill) => {
      const { inner, store, hold, arm } = await overtakenIndex('before');
      arm();
      const reading = store.listGraphs();
      await hold.reached;
      await store.delete([q('urn:emptied')]);
      inner.afterInsert = lose;
      inner.afterUpdate = lose;
      await expect(refill(store)).rejects.toThrow(LOST);
      // The store lists the graph, but the answer of the delete says that it is empty.
      hold.release();
      expect((await reading).sort()).toEqual(await inner.held());
      expect(await store.listGraphs()).toContain('urn:emptied');
      expect(inner.listings).toBe(2);
    });

    it('is used when that write can contradict nothing it holds', async () => {
      const { inner, store, hold, arm } = await overtakenIndex('before');
      arm();
      const reading = store.listGraphs();
      await hold.reached;
      await store.delete([q('urn:emptied')]);
      await store.insert([q(SHARED, 'urn:more')]);
      // A graph that was found with data still has some after an insert, and an insert that never started refilled nothing.
      inner.afterInsert = lose;
      await expect(store.insert([q(SHARED, 'urn:other')])).rejects.toThrow(LOST);
      inner.beforeInsert = async () => { throw notStarted('insert'); };
      await expect(store.insert([q('urn:emptied')])).rejects.toThrow('not started');
      hold.release();
      expect((await reading).sort()).toEqual(await inner.held());
      expect(inner.listings).toBe(1);
    });

    it.each(['delete', 'dropGraph'] as const)('makes a %s read its graph again', async (emptying) => {
      const { inner, store } = await overtakenIndex('before');
      await store.listGraphs();
      const emptied = pause();
      // The delete has read the graph, and the drop has emptied it, before the insert reaches the store.
      if (emptying === 'delete') inner.afterPresence = emptied.park;
      else inner.afterDrop = emptied.park;
      const writing = emptying === 'delete' ? store.delete([q('urn:emptied')]) : store.dropGraph('urn:emptied');
      await emptied.reached;
      inner.afterPresence = async () => {};
      inner.afterInsert = lose;
      await expect(store.insert([q('urn:emptied')])).rejects.toThrow(LOST);
      emptied.release();
      await writing;
      expect((await store.listGraphs()).sort()).toEqual(await inner.held());
      expect(await store.listGraphs()).toContain('urn:emptied');
      expect(inner.listings).toBe(1);
    });
  });

  it('certifies a required revision only for the membership the store listed', async () => {
    const graphInventoryRevision = { key: 'urn:read-graph', revision: '1' };
    // The write changes no membership: the listing answers for the revision.
    const same = await overtakenIndex('after');
    same.arm();
    const certified = same.store.listGraphs({ graphInventoryRevision });
    await same.hold.reached;
    await same.store.insert([q(SHARED, 'urn:more')]);
    same.hold.release();
    await certified;
    expect(same.inner.listings).toBe(1);
    // The write creates a graph the listing did not find: the store is listed again.
    const changed = await overtakenIndex('after');
    changed.arm();
    const repeated = changed.store.listGraphs({ graphInventoryRevision });
    await changed.hold.reached;
    await changed.store.insert([q('urn:created')]);
    changed.hold.release();
    expect((await repeated).sort()).toEqual(await changed.inner.held());
    expect(changed.inner.listings).toBe(2);
    // The write is in the store and its effect is still being read: the store is listed again.
    const settling = await overtakenIndex('after');
    settling.arm();
    const presence = pause();
    settling.inner.beforePresence = presence.park;
    const waited = settling.store.listGraphs({ graphInventoryRevision });
    await settling.hold.reached;
    const deleting = settling.store.delete([q('urn:emptied')]);
    await presence.reached;
    settling.hold.release();
    expect((await waited).sort()).toEqual(await settling.inner.held());
    expect(settling.inner.listings).toBe(2);
    presence.release();
    await deleting;
    expect((await settling.store.listGraphs()).sort()).toEqual(await settling.inner.held());
  });

  it('certifies no required revision while one of several writes to a graph is still settling it', async () => {
    const { inner, store, hold: listing, arm } = await overtakenIndex('after');
    await inner.insert([q('urn:emptied', 'urn:other')]);
    arm();
    const reading = store.listGraphs({ graphInventoryRevision: { key: 'urn:read-graph', revision: '1' } });
    await listing.reached;
    // Both deletes finish. The first one read the graph before the second one emptied it, and settles it as listed.
    const [present, settling] = [pause(), pause()];
    inner.afterPresence = present.park;
    const keeping = store.delete([q('urn:emptied')]);
    await present.reached;
    inner.afterPresence = settling.park;
    const emptying = store.delete([q('urn:emptied', 'urn:other')]);
    await settling.reached;
    present.release();
    await keeping;
    listing.release();
    expect((await reading).sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(2);
    settling.release();
    await emptying;
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
  });
});

describe('an insert or a drop, which knows its own effect', () => {
  const MANY = Array.from({ length: 400 }, (_, index) => `urn:many:${index}`);

  async function indexed(...graphs: string[]) {
    const inner = new OvertakenListingStore();
    await inner.insert([q('urn:kept'), ...graphs.map((graph) => q(graph))]);
    const clock = { now: 0 };
    const store = new GraphSetIndexStore(inner, { revalidateMs: 100, now: () => clock.now });
    await store.listGraphs();
    return { inner, store, clock };
  }

  it('reads nothing when a listing is published before it finishes', async () => {
    const { inner, store, clock } = await indexed('urn:dropped');
    // The listing reads the store before either write, so it has none of the new graphs, and the dropped one.
    const [listed, inserted, dropped] = [pause(), pause(), pause()];
    inner.afterListing = listed.park;
    clock.now = 1_000;
    const refreshing = store.listGraphs();
    await listed.reached;
    inner.afterInsert = inserted.park;
    inner.afterDrop = dropped.park;
    const writing = [store.insert(MANY.map((graph) => q(graph))), store.dropGraph('urn:dropped')];
    await Promise.all([inserted.reached, dropped.reached]);
    listed.release();
    expect((await refreshing).sort()).toEqual(['urn:dropped', 'urn:kept']);
    inserted.release();
    dropped.release();
    await Promise.all(writing);
    expect(inner.presenceReads).toBe(0);
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(2);
  });

  it.each([
    ['one insert of several hundred graphs', [MANY]],
    ['many inserts of one graph each', MANY.slice(0, 40).map((graph) => [graph])],
  ])('sends only a few presence reads when a write of unknown scope overtakes %s', async (_name, inserts) => {
    const { inner, store } = await indexed();
    const inserted = pause();
    inner.afterInsert = inserted.park;
    inner.beforePresence = () => turns(3);
    const writing = inserts.map((graphs) => store.insert(graphs.map((graph) => q(graph))));
    await inserted.reached;
    await store.update('DELETE WHERE { GRAPH <urn:kept> { ?s ?p ?o } }');
    // The listing it asks for is published before the inserts finish, so each of them is in doubt.
    await store.listGraphs();
    inserted.release();
    await Promise.all(writing);
    expect(inner.presenceReadsAtOnce).toBeLessThanOrEqual(8);
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(2);
  });

  it('keeps reading after more reads than are allowed at once, also when some fail', async () => {
    const { inner, store } = await indexed();
    const contested = Array.from({ length: 24 }, (_, index) => `urn:contested:${index}`);
    for (const [index, graph] of contested.entries()) {
      const inserted = pause();
      inner.afterInsert = inserted.park;
      const inserting = store.insert([q(graph)]);
      await inserted.reached;
      await store.delete([q(graph)]);
      inner.failPresence = index < 12;
      inserted.release();
      await inserting;
      inner.failPresence = false;
    }
    // Only the graphs whose read failed stay listed though empty.
    expect((await store.listGraphs()).sort()).toEqual([...contested.slice(0, 12), 'urn:kept'].sort());
    expect(inner.listings).toBe(1);
  });

  it('reads nothing after a write of unknown scope while no listing is in flight', async () => {
    const { inner, store } = await indexed('urn:dropped');
    const [inserted, dropped] = [pause(), pause()];
    inner.afterInsert = inserted.park;
    inner.afterDrop = dropped.park;
    const writing = [store.insert([q('urn:contested')]), store.dropGraph('urn:dropped')];
    await Promise.all([inserted.reached, dropped.reached]);
    await store.update('DELETE WHERE { GRAPH <urn:contested> { ?s ?p ?o } }');
    inserted.release();
    dropped.release();
    await Promise.all(writing);
    // The next read lists the store in any case.
    expect(inner.presenceReads).toBe(0);
    expect(await store.listGraphs()).toEqual(['urn:kept']);
    expect(inner.listings).toBe(2);
  });

  it('lists what it wrote, without a full listing, when the read after another write fails', async () => {
    const { inner, store, clock } = await indexed('urn:refilled');
    const [inserted, dropped] = [pause(), pause()];
    // An insert while another write empties its graph, and a drop while another write refills its graph.
    inner.afterInsert = inserted.park;
    const inserting = store.insert([q('urn:contested')]);
    await inserted.reached;
    inner.afterInsert = async () => {};
    await store.delete([q('urn:contested')]);
    inner.afterDrop = dropped.park;
    const dropping = store.dropGraph('urn:refilled');
    await dropped.reached;
    await store.insert([q('urn:refilled')]);
    const before = inner.presenceReads;
    inner.failPresence = true;
    inserted.release();
    dropped.release();
    await Promise.all([inserting, dropping]);
    expect(inner.presenceReads - before).toBe(2);
    expect((await store.listGraphs()).sort()).toEqual(['urn:contested', 'urn:kept', 'urn:refilled']);
    expect(inner.listings).toBe(1);
    // The next revalidation drops the graph that turned out empty.
    clock.now = 1_000;
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(await inner.held()).toEqual(['urn:kept', 'urn:refilled']);
  });

  it.each([
    ['an insert', 'urn:contested', (store: GraphSetIndexStore) => store.insert([q('urn:contested')])],
    ['a drop', 'urn:refilled', (store: GraphSetIndexStore) => store.dropGraph('urn:refilled')],
  ])('is not worth a full listing when other writes overtake every presence read of %s', async (_name, graph, write) => {
    const { inner, store } = await indexed('urn:refilled');
    const written = pause();
    inner.afterInsert = written.park;
    inner.afterDrop = written.park;
    const writing = write(store);
    await written.reached;
    inner.afterInsert = async () => {};
    inner.afterDrop = async () => {};
    await store.insert([q(graph)]);
    await store.dropGraph(graph);
    // Other writes empty and refill the graph during each read. The last one leaves data behind.
    let reads = 0;
    inner.afterPresence = async () => {
      await store.dropGraph(graph);
      await store.insert([q(graph)]);
      if (++reads < 4) await store.dropGraph(graph);
    };
    written.release();
    await writing;
    expect(reads).toBe(4);
    expect(await inner.held()).toContain(graph);
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(1);
  });

  it('keeps the answer for one of its graphs when the read of another one fails', async () => {
    const { inner, store } = await indexed();
    const inserted = pause();
    inner.afterInsert = inserted.park;
    const inserting = store.insert([q('urn:unread'), q('urn:read')]);
    await inserted.reached;
    await store.delete([q('urn:unread')]);
    await store.delete([q('urn:read')]);
    // The first read has failed before the second one answers, and that one finds its graph empty.
    const answered = pause();
    inner.afterPresence = answered.park;
    inner.beforePresence = async (graph) => { if (graph === 'urn:unread') throw new Error('presence read failed'); };
    inserted.release();
    await answered.reached;
    answered.release();
    await inserting;
    expect((await store.listGraphs()).sort()).toEqual(['urn:kept', 'urn:unread']);
    expect(inner.listings).toBe(1);
  });

  it('does not make the next insert read when its own read fails', async () => {
    const { inner, store } = await indexed();
    const [first, second] = [pause(), pause()];
    inner.afterInsert = first.park;
    const inserting = store.insert([q('urn:contested')]);
    await first.reached;
    await store.delete([q('urn:contested')]);
    inner.afterInsert = second.park;
    const refilling = store.insert([q('urn:contested', 'urn:other')]);
    await second.reached;
    const before = inner.presenceReads;
    inner.failPresence = true;
    first.release();
    await inserting;
    second.release();
    await refilling;
    expect(inner.presenceReads - before).toBe(1);
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(1);
  });

  it('lets no older answer stand when the read of a drop fails', async () => {
    const { inner, store } = await indexed('urn:dropped');
    const [present, inserted, dropped] = [pause(), pause(), pause()];
    // A delete finds the graph present, but the answer is late. An insert and then the drop reach the store.
    inner.afterPresence = present.park;
    const deleting = store.delete([q('urn:dropped', 'urn:other')]);
    await present.reached;
    inner.afterPresence = async () => {};
    inner.afterInsert = inserted.park;
    const inserting = store.insert([q('urn:dropped')]);
    await inserted.reached;
    inner.afterDrop = dropped.park;
    const dropping = store.dropGraph('urn:dropped');
    await dropped.reached;
    inserted.release();
    await inserting;
    inner.failPresence = true;
    dropped.release();
    await dropping;
    inner.failPresence = false;
    present.release();
    await deleting;
    expect(await store.listGraphs()).toEqual(['urn:kept']);
    expect(inner.listings).toBe(1);
  });

  it('repeats a listing it finished during when the read after another write fails', async () => {
    const { inner, store, clock } = await indexed();
    const [inserted, listed] = [pause(), pause()];
    inner.afterInsert = inserted.park;
    const inserting = store.insert([q('urn:contested')]);
    await inserted.reached;
    await store.delete([q('urn:contested')]);
    clock.now = 1_000;
    inner.afterListing = listed.park;
    const reading = store.listGraphs();
    await listed.reached;
    inner.failPresence = true;
    inserted.release();
    await inserting;
    listed.release();
    expect(await reading).toEqual(['urn:kept']);
    expect(inner.listings).toBe(3);
  });
});

describe('a presence read that writes to the same graph overtake', () => {
  it('is not sent for a graph that storage never lists', async () => {
    const inner = new OvertakenListingStore();
    const store = new GraphSetIndexStore(inner);
    await store.listGraphs();
    const hidden = `${ATOMIC_GRAPH_REPLACE_STAGING_PREFIX}orphan`;
    await store.insert([q('urn:kept'), q(hidden), q(hidden, 'urn:other')]);
    await store.delete([q(hidden)]);
    expect(inner.presenceReads).toBe(0);
    expect(await store.listGraphs()).toEqual(['urn:kept']);
    expect(inner.listings).toBe(1);
  });

  it('settles a graph found present at once, however many writes finish meanwhile', async () => {
    const inner = new OxigraphStore();
    await inner.insert([q(SHARED), q(SHARED, 'urn:job')]);
    const controlled = new ControlledProbeStore(inner);
    const store = new GraphSetIndexStore(controlled);
    await store.listGraphs();
    controlled.enableProbeGates();
    const deleting = store.deleteByPatternWithoutCount({ graph: SHARED, subject: 'urn:job' });
    await controlled.waitForProbe();
    for (let write = 0; write < 10; write++) await store.insert([q(SHARED, `urn:share:${write}`)]);
    controlled.releaseProbe();
    await deleting;
    expect(controlled.hasGraphOptions).toHaveLength(1);
    await expect(store.listGraphs()).resolves.toEqual([SHARED]);
    expect(controlled.listGraphsCalls).toBe(1);
  });

  it('reads again when the graph was emptied after it was found present', async () => {
    const inner = new OxigraphStore();
    await inner.insert([q(SHARED), q(SHARED, 'urn:job')]);
    const controlled = new ControlledProbeStore(inner);
    const store = new GraphSetIndexStore(controlled);
    await store.listGraphs();
    controlled.enableProbeGates();
    const deleting = store.delete([q(SHARED, 'urn:job')]);
    await controlled.waitForProbe();
    await store.dropGraph(SHARED);
    controlled.disableProbeGates();
    controlled.releaseProbe();
    await deleting;
    await expect(store.listGraphs()).resolves.toEqual([]);
    expect(controlled.listGraphsCalls).toBe(1);
  });

  it('reads again when a listing published meanwhile no longer has the graph it found', async () => {
    const inner = new OxigraphStore();
    await inner.insert([q(SHARED), q(SHARED, 'urn:job')]);
    const clock = { now: 0 };
    const controlled = new ControlledProbeStore(inner);
    const store = new GraphSetIndexStore(controlled, { revalidateMs: 100, now: () => clock.now });
    await store.listGraphs();
    controlled.enableProbeGates();
    const deleting = store.delete([q(SHARED, 'urn:job')]);
    await controlled.waitForProbe();
    // Something outside the index removes the graph, and only a listing can tell.
    await inner.dropGraph(SHARED);
    clock.now = 1_000;
    await expect(store.listGraphs()).resolves.toEqual([]);
    controlled.disableProbeGates();
    controlled.releaseProbe();
    await deleting;
    await expect(store.listGraphs()).resolves.toEqual([]);
    expect(controlled.hasGraphOptions).toHaveLength(2);
    expect(controlled.listGraphsCalls).toBe(2);
  });

  it('does not undo a write that finished during a caller\'s own presence read', async () => {
    const controlled = new ControlledProbeStore(new OxigraphStore());
    const store = new GraphSetIndexStore(controlled);
    await store.listGraphs();
    controlled.enableProbeGates();
    const reading = store.hasGraph(SHARED);
    await controlled.waitForProbe();
    await store.insert([q(SHARED)]);
    controlled.releaseProbe();
    await expect(reading).resolves.toBe(false);
    await expect(store.listGraphs()).resolves.toEqual([SHARED]);
  });
});

/** Deterministic pseudo-random numbers (mulberry32), so a failing seed replays. */
function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

const SUBJECTS = ['urn:s0', 'urn:s1'];

/** What a generated run has to cope with. The longest waits count event-loop turns, before and after a request. */
interface Conditions {
  readonly graphs: number;
  readonly presenceWait: number;
  readonly listingWait: number;
  readonly presenceFailsOneIn: number;
  /** Whether the presence reads of inserts and drops fail too: a graph may then stay listed though empty. */
  readonly ownAnswerReadsFail: boolean;
  /** Whether some writes name no graph. */
  readonly opaque: boolean;
}

/** Marks the inserts and drops, whose own presence reads fail without a full listing. */
const OWN_ANSWER: QueryOptions = { source: 'generated.own-answer' };

/** Requests reach the store and answer after a random wait; some presence reads and listings fail. */
class SlowStore extends OxigraphStore {
  listings = 0;
  healthy = false;
  /** Graphs an insert or a drop could not read or always read too early: until the next revalidation they may be listed though empty. */
  readonly unread = new Set<string>();

  constructor(readonly random: (below: number) => number, readonly conditions: Conditions) { super(); }

  async sent<T>(work: () => Promise<T>): Promise<T> {
    await turns(this.random(4));
    const result = await work();
    await turns(this.random(4));
    return result;
  }

  override insert(quads: Quad[], options?: QueryOptions) { return this.sent(() => super.insert(quads, options)); }
  override delete(quads: Quad[], options?: QueryOptions) { return this.sent(() => super.delete(quads, options)); }
  override deleteByPattern(pattern: Partial<Quad>, options?: QueryOptions) { return this.sent(() => super.deleteByPattern(pattern, options)); }
  override deleteBySubjectPrefix(graph: string, prefix: string, options?: QueryOptions) { return this.sent(() => super.deleteBySubjectPrefix(graph, prefix, options)); }
  override dropGraph(graph: string, options?: QueryOptions) { return this.sent(() => super.dropGraph(graph, options)); }
  override replaceSubject(graph: string, subject: string, quads: Quad[], options?: QueryOptions) { return this.sent(() => super.replaceSubject(graph, subject, quads, options)); }
  override update(sparql: string, options?: QueryOptions) { return this.sent(() => super.update(sparql, options)); }
  override async replaceGraph(graph: string, quads: Quad[], options?: QueryOptions) {
    await this.sent(() => super.replaceGraph(graph, quads, options));
    if (this.random(4) === 0) throw new Error('the answer was lost after the commit');
  }
  override async hasGraph(graph: string, options?: QueryOptions) {
    const { presenceWait, presenceFailsOneIn, ownAnswerReadsFail } = this.conditions;
    await turns(this.random(presenceWait));
    const present = await super.hasGraph(graph, options);
    await turns(this.random(presenceWait));
    const ownAnswer = options?.source === OWN_ANSWER.source;
    if ((ownAnswer && !ownAnswerReadsFail) || this.random(presenceFailsOneIn) !== 0) return present;
    if (ownAnswer) this.unread.add(graph);
    throw new Error('presence read failed');
  }
  override async listGraphs(options?: QueryOptions) {
    this.listings++;
    await turns(this.random(this.conditions.listingWait));
    const graphs = await super.listGraphs(options);
    await turns(this.random(this.conditions.listingWait));
    if (!this.healthy && this.random(30) === 0) throw new Error('listing failed');
    return graphs;
  }

  /** What the store holds now, read without a wait. */
  held(): Promise<string[]> { return super.listGraphs(); }
}

/** Runs generated writes, readers and revalidations concurrently, and compares every settled answer with the store. */
async function runGenerated(seed: number, conditions: Conditions): Promise<SlowStore> {
  const random = randomFrom(seed);
  const inner = new SlowStore(random, conditions);
  const GRAPHS = Array.from({ length: conditions.graphs }, (_, index) => `urn:generated:${index}`);
  const clock = { now: 0 };
  const store = new GraphSetIndexStore(inner, {
    revalidateMs: 5, revalidate: random(2) === 0 ? 'background' : 'blocking', now: () => clock.now,
    // An insert or a drop whose reads were all overtaken falls back on its own answer. The event names no graph.
    onDiagnostic: ({ type, source }) => {
      if (type === 'probe-retry-exhausted' && (source === 'insert' || source === 'dropGraph')) GRAPHS.forEach((graph) => inner.unread.add(graph));
    },
  } as GraphSetIndexStoreOptions & { onDiagnostic: (event: GraphSetDiagnosticEvent) => void });
  const active = new Map<string, number>();
  const version = new Map<string, number>();
  const pick = () => GRAPHS[random(GRAPHS.length)]!;
  const quad = (graph: string): Quad => q(graph, SUBJECTS[random(SUBJECTS.length)]);

  const write = async (graphs: readonly string[], work: () => Promise<unknown>) => {
    for (const graph of graphs) {
      active.set(graph, (active.get(graph) ?? 0) + 1);
      version.set(graph, (version.get(graph) ?? 0) + 1);
    }
    try { await work(); } catch (error) {
      expect((error as Error).message).toBe('the answer was lost after the commit');
    } finally {
      for (const graph of graphs) active.set(graph, active.get(graph)! - 1);
    }
  };

  const WRITES: ReadonlyArray<() => Promise<void>> = [
    () => { const graphs = [...new Set([pick(), pick()])]; return write(graphs, () => store.insert(graphs.map(quad), OWN_ANSWER)); },
    () => { const graph = pick(); return write([graph], () => store.insert([quad(graph)], OWN_ANSWER)); },
    () => { const graph = pick(); return write([graph], () => store.delete([quad(graph)])); },
    () => { const graph = pick(); return write([graph], () => store.deleteByPattern({ graph, subject: SUBJECTS[random(2)] })); },
    () => { const graph = pick(); return write([graph], () => store.deleteByPatternWithoutCount({ graph })); },
    () => { const graph = pick(); return write([graph], () => store.deleteBySubjectPrefix(graph, 'urn:s')); },
    () => { const graph = pick(); return write([graph], () => store.dropGraph(graph, OWN_ANSWER)); },
    () => { const graph = pick(); return write([graph], () => store.replaceGraph(graph, random(2) ? [quad(graph)] : [])); },
    () => { const graph = pick(); return write([graph], () => store.replaceSubject(graph, SUBJECTS[0]!, random(2) ? [q(graph, SUBJECTS[0])] : [])); },
    // Creates its target only if the source holds something, so it often matches nothing.
    () => {
      const [from, to] = [pick(), pick()];
      return write([to], () => store.update(`INSERT { GRAPH <${to}> { ?s ?p ?o } } WHERE { GRAPH <${from}> { ?s ?p ?o } }`, { touchedGraphs: [to] }));
    },
    ...(conditions.opaque ? [
      () => { const graph = pick(); return write([graph], () => store.update(`DELETE WHERE { GRAPH <${graph}> { ?s ?p ?o } }`)); },
      () => write(GRAPHS, () => store.deleteByPattern({ subject: SUBJECTS[0] })),
    ] : []),
  ];

  /** No graph may be missing, and only one whose insert or drop fell back on its own answer may be listed though empty. */
  const agrees = (graph: string, listed: boolean, held: boolean) => listed === held || (listed && inner.unread.has(graph));

  /** An answer must hold for every graph no write touched while it was read. */
  const read = async () => {
    const untouched = GRAPHS.filter((graph) => !active.get(graph)).map((graph) => [graph, version.get(graph)] as const);
    let graphs: string[];
    try { graphs = await store.listGraphs(); } catch { return; }
    const held = await inner.held();
    for (const [graph, seen] of untouched) {
      if (version.get(graph) !== seen) continue;
      const listed = graphs.includes(graph);
      expect(agrees(graph, listed, held.includes(graph)), `seed ${seed}: ${graph} ${listed ? 'listed though empty' : 'missing'}`).toBe(true);
    }
  };

  const worker = async (steps: number) => {
    for (let step = 0; step < steps; step++) {
      clock.now += random(3);
      const kind = random(10);
      if (kind < 7) await WRITES[random(WRITES.length)]!();
      else if (kind < 9) await read();
      else await store.hasGraph(pick()).catch(() => false);
    }
  };

  for (let round = 0; round < 6; round++) {
    await Promise.all([worker(12), worker(12), worker(12), worker(12)]);
    // Nothing is in flight and nothing is due: only the maintained index, or a rebuild a write asked for, answers.
    inner.healthy = true;
    const listed = await store.listGraphs();
    const held = await inner.held();
    const wrong = GRAPHS.filter((graph) => !agrees(graph, listed.includes(graph), held.includes(graph)));
    expect(wrong, `seed ${seed}, round ${round}`).toEqual([]);
    if (inner.unread.size > 0) {
      clock.now += 1_000_000;
      const revalidated = await store.listGraphs({ currentCatalog: true });
      expect(revalidated.sort(), `seed ${seed}, round ${round}, revalidated`).toEqual(held.sort());
      inner.unread.clear();
    }
    inner.healthy = false;
  }
  return inner;
}

describe('generated concurrent writes', () => {
  type Case = Omit<Conditions, 'ownAnswerReadsFail' | 'opaque'> & { seeds: number };
  it.each<[string, Case]>([
    ['quick presence reads', { seeds: 40, graphs: 6, presenceWait: 4, listingWait: 12, presenceFailsOneIn: 40 }],
    // An answer can arrive during a listing that started after a write the answer missed, and that write's own read can fail.
    ['slow presence reads that often fail', { seeds: 100, graphs: 3, presenceWait: 16, listingWait: 24, presenceFailsOneIn: 3 }],
  ])('leave the index equal to the store\'s own listing, with %s', async (_name, { seeds, ...conditions }) => {
    for (let seed = 1; seed <= seeds; seed++) {
      await runGenerated(seed, { ...conditions, ownAnswerReadsFail: seed % 4 < 2, opaque: seed % 2 === 0 });
    }
  }, 120_000);
});
