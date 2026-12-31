import { describe, expect, it, vi } from 'vitest';
import { isSparqlUpdateOperation } from '@origintrail-official/dkg-core';
import { GraphSetIndexStore, OxigraphStore, PreparedSubjectProjection, type GraphSetIndexStoreOptions, type Quad, type QueryOptions, type QueryResult } from '../src/index.js';
import { ATOMIC_GRAPH_REPLACE_STAGING_PREFIX } from '../src/atomic-graph-replace.js';
import { STORE_OPERATION_OUTCOME_TAG, type StoreOperation } from '../src/store-operation-outcome.js';
import { ControlledProbeStore, q } from './graph-set-index-store-harness.js';
import { HEAD_GRAPH, SEAL, STATE_GRAPH, authorCommitInput, seedOldState } from './rfc64-author-commit-cas-harness.js';

const SHARED = 'did:dkg:context-graph:concurrent/_shared_memory_meta';

async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/** A hook that says when so many requests reached it, and keeps them there until they are let go. */
function pause(requests = 1): { park: () => Promise<void>; reached: Promise<void>; release: () => void } {
  let arrive!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { park: () => { if (--requests === 0) arrive(); return released; }, reached, release };
}

type Args<K extends keyof OxigraphStore> = OxigraphStore[K] extends (...args: infer A) => unknown ? A : never;

/** Sends every write through one method, so that a test can hold it back or lose its answer. */
abstract class SentWritesStore extends OxigraphStore {
  protected abstract sent<T>(write: () => Promise<T>): Promise<T>;

  override insert(...args: Args<'insert'>) { return this.sent(() => super.insert(...args)); }
  override delete(...args: Args<'delete'>) { return this.sent(() => super.delete(...args)); }
  override deleteByPattern(...args: Args<'deleteByPattern'>) { return this.sent(() => super.deleteByPattern(...args)); }
  /** Sent once on every store: the embedded one does it through `deleteByPattern`. */
  override async deleteByPatternWithoutCount(...args: Args<'deleteByPatternWithoutCount'>) { await this.sent(() => super.deleteByPattern(...args)); }
  override deleteBySubjectPrefix(...args: Args<'deleteBySubjectPrefix'>) { return this.sent(() => super.deleteBySubjectPrefix(...args)); }
  override dropGraph(...args: Args<'dropGraph'>) { return this.sent(() => super.dropGraph(...args)); }
  override update(...args: Args<'update'>) { return this.sent(() => super.update(...args)); }
  override replaceGraph(...args: Args<'replaceGraph'>) { return this.sent(() => super.replaceGraph(...args)); }
  override replaceGraphAndSubject(...args: Args<'replaceGraphAndSubject'>) { return this.sent(() => super.replaceGraphAndSubject(...args)); }
  override replaceAssetGroup(...args: Args<'replaceAssetGroup'>) { return this.sent(() => super.replaceAssetGroup(...args)); }
  override replaceSubject(...args: Args<'replaceSubject'>) { return this.sent(() => super.replaceSubject(...args)); }
  override replaceSubjectAndInsert(...args: Args<'replaceSubjectAndInsert'>) { return this.sent(() => super.replaceSubjectAndInsert(...args)); }
  override rfc64AuthorCommitCasV1(...args: Args<'rfc64AuthorCommitCasV1'>) { return this.sent(() => super.rfc64AuthorCommitCasV1(...args)); }
  override async query(sparql: string, options?: QueryOptions): Promise<QueryResult> {
    if (!isSparqlUpdateOperation(sparql)) return super.query(sparql, options);
    await this.update(sparql, options);
    return { type: 'bindings', bindings: [] };
  }

  /** What the store holds now, read past the index, any count and any wait. */
  async held(): Promise<string[]> { return (await super.listGraphs()).sort(); }
}

const LOST = 'the answer was lost after the commit';
const NO_LISTING = 'listing failed';

/** Each kind of request reads the store only after its `before` hook, and answers only after its `after` hook. */
class OvertakenListingStore extends SentWritesStore {
  listings = 0;
  answeredListings = 0;
  presenceReads = 0;
  presenceReadsAtOnce = 0;
  lastPresenceOptions: QueryOptions | undefined;
  failPresence = false;
  failListing = false;
  /** Every write commits, and then its answer is lost. */
  losing = false;
  beforeListing: () => Promise<void> = async () => {};
  afterListing: () => Promise<void> = async () => {};
  beforePresence: (graph: string) => Promise<void> = async () => {};
  afterPresence: () => Promise<void> = async () => {};
  beforeWrite: () => Promise<void> = async () => {};
  afterInsert: () => Promise<void> = async () => {};
  afterDrop: () => Promise<void> = async () => {};
  private presenceReadsInFlight = 0;

  protected override async sent<T>(write: () => Promise<T>): Promise<T> {
    await this.beforeWrite();
    const result = await write();
    if (this.losing) throw new Error(LOST);
    return result;
  }

  override async insert(quads: Quad[], options?: QueryOptions): Promise<void> {
    await super.insert(quads, options);
    await this.afterInsert();
  }

  override async dropGraph(graph: string, options?: QueryOptions): Promise<void> {
    await super.dropGraph(graph, options);
    await this.afterDrop();
  }

  override async listGraphs(options?: QueryOptions): Promise<string[]> {
    this.listings++;
    await this.beforeListing();
    if (this.failListing) throw new Error(NO_LISTING);
    const graphs = await super.listGraphs(options);
    await new Promise((resolve) => setTimeout(resolve, 40));
    await this.afterListing();
    this.answeredListings++;
    return graphs;
  }

  override async hasGraph(graph: string, options?: QueryOptions): Promise<boolean> {
    this.presenceReads++;
    this.lastPresenceOptions = options;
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
}

function notStarted(storeOperation: StoreOperation): Error {
  return Object.assign(new Error('not started'), { storeOperationOutcomeTag: STORE_OPERATION_OUTCOME_TAG, storeOperation, outcome: 'not_started' });
}

type NamedWrite = readonly [name: string, write: (store: GraphSetIndexStore) => Promise<unknown>];
const CREATE_AND_EMPTY = 'INSERT DATA { GRAPH <urn:created> { <urn:s> <urn:p> "v" } }; DELETE WHERE { GRAPH <urn:emptied> { ?s ?p ?o } }';

/** Every write that names its graphs. Each creates `urn:created`, empties `urn:emptied`, or does both or neither. */
const SCOPED_WRITES: readonly NamedWrite[] = [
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
  ['update that creates and empties', (store) => store.update(CREATE_AND_EMPTY, { touchedGraphs: ['urn:created', 'urn:emptied'] })],
  ['update that matches nothing', (store) => store.update(
    'DELETE { GRAPH <urn:absent> { ?s ?p ?o } } INSERT { GRAPH <urn:absent> { ?s ?p "x" } } WHERE { GRAPH <urn:absent> { ?s ?p ?o } }',
    { touchedGraphs: ['urn:absent'] })],
];

/** The writes that may name no graph. */
const UNSCOPED_WRITES: readonly NamedWrite[] = [
  ['update without a hint', (store) => store.update(CREATE_AND_EMPTY)],
  ['update sent as a query', (store) => store.query(CREATE_AND_EMPTY)],
  ['deleteByPattern without a graph', (store) => store.deleteByPattern({ subject: 'urn:s' })],
  ['deleteByPatternWithoutCount without a graph', (store) => store.deleteByPatternWithoutCount({ subject: 'urn:s' })],
];

/** Runs a write that commits and then loses its answer. */
async function lose(inner: OvertakenListingStore, writing: () => Promise<unknown>): Promise<void> {
  inner.losing = true;
  await expect(writing()).rejects.toThrow(LOST);
  inner.losing = false;
}

async function overtakenIndex(when: 'before' | 'after', options: GraphSetIndexStoreOptions = {}) {
  const inner = new OvertakenListingStore();
  await inner.insert([q('urn:kept'), q('urn:emptied'), q(SHARED)]);
  await seedOldState(inner);
  const clock = { now: 0 };
  const store = new GraphSetIndexStore(inner, { revalidateMs: 100, now: () => clock.now, ...options });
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
    try {
      await hold.reached;
      await vi.waitFor(() => expect(written).toBeGreaterThan(10), { timeout: 10_000 });
    } finally {
      hold.release();
      // The writer goes on until the listing is there.
      await reading.finally(() => { writing = false; });
      await writer;
    }
    expect(inner.listings).toBe(2);
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
  });

  it.each(UNSCOPED_WRITES)('is repeated for a write that names no graph: %s', async (_name, write) => {
    const { inner, store, hold, arm } = await overtakenIndex('after');
    arm();
    const reading = store.listGraphs();
    await hold.reached;
    await write(store);
    hold.release();
    expect((await reading).sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(2);
  });

  it.each([[1, 1], [2, 1], [3, 2]])(
    'leaves a write whose effect could not be read to be read again, and then to one listing for the next caller: %i failed reads', async (failures, listings) => {
      const { inner, store, hold, arm } = await overtakenIndex('after');
      arm();
      const reading = store.listGraphs();
      await hold.reached;
      let failed = 0;
      inner.beforePresence = async () => { if (failed++ < failures) throw new Error('presence read failed'); };
      await store.delete([q('urn:emptied')]);
      hold.release();
      // The delete ended after this caller came, so one listing is enough for it.
      expect((await reading).includes('urn:emptied')).toBe(failures > 1);
      expect(inner.listings).toBe(1);
      expect((await store.listGraphs()).sort()).toEqual(await inner.held());
      expect(inner.presenceReads).toBe(Math.min(failures + 1, 3));
      expect(inner.listings).toBe(listings);
    });

  it('reads the graph again when an answer laid over it may be older than a write whose effect could not be read', async () => {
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
    inner.afterPresence = async () => {};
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
    inner.failPresence = false;
    listed.release();
    expect(await reading).toEqual([]);
    expect(await store.listGraphs()).toEqual([]);
    expect(inner.listings).toBe(2);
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

  it('certifies a required revision after a caller\'s own presence read found what the store then listed', async () => {
    const { inner, store, hold, arm } = await overtakenIndex('before');
    await store.listGraphs();
    arm();
    const reading = store.listGraphs({ graphInventoryRevision: { key: 'urn:read-graph', revision: '1' } });
    await hold.reached;
    // Something outside the index empties the graph.
    await inner.dropGraph('urn:emptied');
    expect(await store.hasGraph('urn:emptied')).toBe(false);
    hold.release();
    expect((await reading).sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(2);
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

describe('a write whose answer is lost after the commit', () => {
  /** A replacement asks for a full listing, as does a write that names no graph. */
  const LOST_WRITES = [
    ...SCOPED_WRITES.map(([name, write]) => [name, write, /^(replace|rfc64)/.test(name) ? 2 : 1] as const),
    ...UNSCOPED_WRITES.map(([name, write]) => [name, write, 2] as const),
  ];

  describe.each(LOST_WRITES)('%s', (_name, write, listings) => {
    it('is in the list the next read gets', async () => {
      const { inner, store } = await overtakenIndex('before');
      await store.listGraphs();
      await lose(inner, () => write(store));
      expect((await store.listGraphs()).sort()).toEqual(await inner.held());
      expect(inner.listings).toBe(listings);
    });

    it.each(['before', 'after'] as const)('is in a listing in flight, held %s it reads the store, whatever was settled before', async (when) => {
      const { inner, store, hold, arm } = await overtakenIndex(when);
      arm();
      const reading = store.listGraphs();
      await hold.reached;
      await store.insert([q('urn:emptied')]);
      await store.dropGraph('urn:created');
      await lose(inner, () => write(store));
      hold.release();
      expect((await reading).sort()).toEqual(await inner.held());
      expect((await store.listGraphs()).sort()).toEqual(await inner.held());
      expect(inner.listings).toBe(listings);
    });

    it('leaves no presence read in flight with an older answer', async () => {
      const { inner, store } = await overtakenIndex('before');
      await store.listGraphs();
      const read = pause(2);
      inner.afterPresence = read.park;
      // Two deletes that match nothing: one graph is found with data, the other one empty.
      const deleting = ['urn:emptied', 'urn:created'].map((graph) => store.delete([q(graph, 'urn:none')]));
      await read.reached;
      inner.afterPresence = async () => {};
      await lose(inner, () => write(store));
      read.release();
      await Promise.all(deleting);
      expect((await store.listGraphs()).sort()).toEqual(await inner.held());
      expect(inner.listings).toBe(listings);
    });
  });

  it.each<[string, (store: GraphSetIndexStore) => Promise<unknown>, (store: GraphSetIndexStore) => Promise<unknown>]>([
    ['a drop', (store) => store.dropGraph('urn:emptied'), (store) => store.insert([q('urn:emptied')])],
    ['an insert', (store) => store.insert([q('urn:emptied')]), (store) => store.dropGraph('urn:emptied')],
  ])('leaves %s in flight without an answer of its own', async (_name, own, lost) => {
    const { inner, store } = await overtakenIndex('before');
    await store.listGraphs();
    const written = pause();
    inner.afterInsert = inner.afterDrop = written.park;
    const writing = own(store);
    await written.reached;
    await lose(inner, () => lost(store));
    written.release();
    await writing;
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(1);
  });

  it.each([
    ['its answer is lost and the read confirms the listing', 'losing', 'urn:none', { reads: 1, listings: 1 }],
    ['its answer is lost and the read changes the listing', 'losing', 'urn:s', { reads: 1, listings: 2 }],
    ['its own read fails and the next one confirms the listing', 'failPresence', 'urn:none', { reads: 2, listings: 1 }],
  ] as const)('lets a required revision be certified once a read settled it: %s', async (_case, fault, subject, { reads, listings }) => {
    const { inner, store, hold, arm } = await overtakenIndex('after');
    arm();
    const reading = store.listGraphs({ graphInventoryRevision: { key: 'urn:read-graph', revision: '1' } });
    await hold.reached;
    inner[fault] = true;
    await store.delete([q('urn:emptied', subject)]).catch((error: Error) => expect(error.message).toBe(LOST));
    inner[fault] = false;
    hold.release();
    expect((await reading).sort()).toEqual(await inner.held());
    expect(inner.presenceReads).toBe(reads);
    expect(inner.listings).toBe(listings);
  });

  it('costs nothing when it cannot contradict what the index knows, or a later write settles its graph', async () => {
    const { inner, store, hold, arm } = await overtakenIndex('before');
    arm();
    const reading = store.listGraphs();
    await hold.reached;
    await store.insert([q(SHARED, 'urn:more')]);
    await store.dropGraph('urn:created');
    // An insert cannot empty a graph, and a delete or a drop cannot fill one.
    const harmless = async () => {
      await lose(inner, () => store.insert([q(SHARED, 'urn:other')]));
      await lose(inner, () => store.delete([q('urn:created')]));
      await lose(inner, () => store.dropGraph('urn:created'));
      await lose(inner, () => store.delete([q('urn:emptied')]));
      await store.insert([q('urn:emptied')]);
    };
    await harmless();
    hold.release();
    expect((await reading).sort()).toEqual(await inner.held());
    await harmless();
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(inner.presenceReads).toBe(0);
    expect(inner.listings).toBe(1);
  });

  it.each<[StoreOperation, (store: GraphSetIndexStore) => Promise<unknown>]>([
    ['insert', (store) => store.insert([q('urn:created')])],
    ['delete', (store) => store.delete([q('urn:emptied')])],
    ['deleteByPattern', (store) => store.deleteByPattern({ subject: 'urn:s' })],
    ['deleteBySubjectPrefix', (store) => store.deleteBySubjectPrefix('urn:emptied', 'urn:')],
    ['dropGraph', (store) => store.dropGraph('urn:emptied')],
    ['update', (store) => store.update(CREATE_AND_EMPTY)],
    ['update', (store) => store.update(CREATE_AND_EMPTY, { touchedGraphs: ['urn:created', 'urn:emptied'] })],
  ])('is not the case for a %s that never started, which changes nothing', async (operation, write) => {
    const { inner, store, hold, arm } = await overtakenIndex('after');
    arm();
    const reading = store.listGraphs();
    await hold.reached;
    await store.insert([q('urn:emptied')]);
    await store.dropGraph('urn:created');
    inner.beforeWrite = async () => { throw notStarted(operation); };
    await expect(write(store)).rejects.toThrow('not started');
    hold.release();
    expect((await reading).sort()).toEqual(await inner.held());
    await expect(write(store)).rejects.toThrow('not started');
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(inner.presenceReads).toBe(0);
    expect(inner.listings).toBe(1);
  });
});

describe('a graph in doubt that no presence read settles', () => {
  const LOST_AT_OUTAGE: readonly NamedWrite[] = [
    ['insert', (store) => store.insert([q('urn:created')])],
    ['drop', (store) => store.dropGraph('urn:emptied')],
    ['delete', (store) => store.delete([q('urn:emptied')])],
  ];
  const graphInventoryRevision = { key: 'urn:read-graph', revision: '1' };

  describe.each(['blocking', 'background'] as const)('with %s revalidation', (revalidate) => {
    /** A store that answers neither reads nor listings for ten seconds, with a list call every half second. */
    async function outage(write?: NamedWrite[1]) {
      const { inner, clock, store } = await overtakenIndex('before', { revalidate });
      const last = await store.listGraphs({ graphInventoryRevision });
      if (write) await lose(inner, () => write(store));
      inner.failPresence = inner.failListing = true;
      for (clock.now = 0; clock.now <= 10_000; clock.now += 500) {
        expect(await store.listGraphs(), `at ${clock.now} ms`).toEqual(last);
        await turns(2);
      }
      return { inner, clock, store, last };
    }

    it.each(LOST_AT_OUTAGE)('keeps the last list during an outage after a lost %s, and lists the store no more often than without it', async (_name, write) => {
      const without = await outage();
      const { inner, store, last } = await outage(write);
      expect(inner.listings).toBe(without.inner.listings);
      // The graph is still in doubt, and is settled as soon as reads answer again.
      inner.failPresence = false;
      expect(await inner.held()).not.toEqual(last);
      expect((await store.listGraphs()).sort()).toEqual(await inner.held());
      expect(inner.listings).toBe(without.inner.listings);
    });

    it.each(LOST_AT_OUTAGE)('lists the store after a lost %s once a listing is due again, if reads still fail', async (_name, write) => {
      const { inner, clock, store, last } = await outage(write);
      const before = inner.listings;
      inner.failListing = false;
      expect(await store.listGraphs()).toEqual(last);
      expect(inner.listings).toBe(before);
      clock.now = 60_000;
      expect((await store.listGraphs()).sort()).toEqual(await inner.held());
      expect(inner.listings).toBe(before + 1);
      // The pause is over with it, so the next lost write has the store listed at once.
      await lose(inner, () => store.insert([q('urn:later')]));
      expect((await store.listGraphs()).sort()).toEqual(await inner.held());
      expect(inner.listings).toBe(before + 2);
    });

    it.each(LOST_AT_OUTAGE)('gives a caller that needs the current list or a revision an error, and never the last list, after a lost %s', async (_name, write) => {
      const { inner, clock, store } = await outage(write);
      const before = inner.listings;
      // The first one keeps to the pause between listings, as for a revalidation that is due. The second one never does.
      await expect(store.listGraphs({ currentCatalog: true })).rejects.toThrow(NO_LISTING);
      expect(inner.listings).toBe(before);
      await expect(store.listGraphs({ graphInventoryRevision })).rejects.toThrow(NO_LISTING);
      expect(inner.listings).toBe(before + 1);
      clock.now = 60_000;
      await expect(store.listGraphs({ currentCatalog: true })).rejects.toThrow(NO_LISTING);
      expect(inner.listings).toBe(before + 2);
      inner.failListing = false;
      expect((await store.listGraphs({ graphInventoryRevision })).sort()).toEqual(await inner.held());
      inner.failListing = true;
      expect((await store.listGraphs({ currentCatalog: true })).sort()).toEqual(await inner.held());
      expect(inner.listings).toBe(before + 3);
    });
  });

  it.each(LOST_AT_OUTAGE)('has the store listed once for all callers after a lost %s, while listings answer', async (_name, write) => {
    const { inner, store } = await overtakenIndex('before');
    await store.listGraphs();
    inner.failPresence = true;
    await lose(inner, () => write(store));
    const lists = await Promise.all([store.listGraphs(), store.listGraphs({ currentCatalog: true }), store.listGraphs({ priority: 'ack' })]);
    for (const listed of [...lists, await store.listGraphs()]) expect(listed.sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(2);
  });

  it('has the store listed at most once per call when every call revalidates and nothing answers', async () => {
    const { inner, store } = await overtakenIndex('before', { revalidateMs: 0 });
    const last = await store.listGraphs();
    await lose(inner, () => store.insert([q('urn:created')]));
    inner.failPresence = inner.failListing = true;
    for (const listings of [2, 3]) {
      expect(await store.listGraphs()).toEqual(last);
      expect(inner.listings).toBe(listings);
    }
    await expect(store.listGraphs({ currentCatalog: true })).rejects.toThrow(NO_LISTING);
    expect(inner.listings).toBe(4);
  });

  it('has the store listed in spite of the pause once any listing answered again, even one that was not used', async () => {
    const { inner, store, hold, arm } = await overtakenIndex('after');
    await store.listGraphs();
    await lose(inner, () => store.insert([q('urn:created')]));
    inner.failPresence = inner.failListing = true;
    expect(await store.listGraphs()).not.toContain('urn:created');
    inner.failListing = false;
    arm();
    const certified = store.listGraphs({ graphInventoryRevision });
    await hold.reached;
    // This listing answers, but without the new graph, so it is repeated for the revision. The second one is held back.
    await store.insert([q('urn:other')]);
    const repeated = pause();
    inner.beforeListing = repeated.park;
    hold.release();
    await repeated.reached;
    inner.beforeListing = inner.afterListing = async () => {};
    const before = inner.listings;
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(inner.listings - before).toBe(1);
    repeated.release();
    expect((await certified).sort()).toEqual(await inner.held());
  });

  it('is in the list of a caller that came after the write, although it joined a listing that is older', async () => {
    const { inner, clock, store, hold, arm } = await overtakenIndex('after');
    await store.listGraphs();
    clock.now = 1_000;
    arm();
    const earlier = store.listGraphs();
    await hold.reached;
    inner.afterListing = async () => {};
    inner.failPresence = true;
    await lose(inner, () => store.insert([q('urn:created')]));
    const later = store.listGraphs();
    hold.release();
    await earlier;
    expect(await later).toContain('urn:created');
    expect(inner.listings).toBe(3);
  });

  it('waits for the background listing in flight instead of starting another one', async () => {
    const { inner, clock, store, hold, arm } = await overtakenIndex('before', { revalidate: 'background' });
    await store.listGraphs();
    await lose(inner, () => store.insert([q('urn:created')]));
    inner.failPresence = true;
    clock.now = 1_000;
    arm();
    const reading = store.listGraphs();
    await hold.reached;
    await turns(2);
    hold.release();
    expect(await reading).toContain('urn:created');
    expect(inner.listings).toBe(2);
  });
});

describe('a write that commits after its failure was reported', () => {
  const LATE_WRITES: ReadonlyArray<[string, (store: GraphSetIndexStore | OxigraphStore) => Promise<unknown>]> = [
    ['insert', (store) => store.insert([q('urn:created')])],
    ['drop', (store) => store.dropGraph('urn:emptied')],
  ];

  it.each(LATE_WRITES)('is in the list when a listing in flight found it, although an older read did not: %s', async (_name, write) => {
    const { inner, clock, store, hold, arm } = await overtakenIndex('before', { revalidate: 'background' });
    const before = (await store.listGraphs()).sort();
    clock.now = 1_000;
    arm();
    await store.listGraphs();
    await hold.reached;
    inner.beforeWrite = async () => { throw new Error('timed out'); };
    await expect(write(store)).rejects.toThrow('timed out');
    inner.beforeWrite = async () => {};
    // The read is right, and the write reaches the store only after it.
    expect((await store.listGraphs()).sort()).toEqual(before);
    expect(inner.presenceReads).toBe(1);
    await write(inner);
    hold.release();
    await turns(2);
    // The listing ends in the background.
    await vi.waitFor(() => expect(inner.answeredListings).toBe(2), { timeout: 10_000 });
    expect(await inner.held()).not.toEqual(before);
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(inner.presenceReads).toBe(2);
    expect(inner.listings).toBe(2);
  });

  it.each(LATE_WRITES.flatMap(([name, write]) => [
    [name, 'any caller', write, undefined] as const,
    [name, 'a caller of the current list', write, { currentCatalog: true }] as const,
  ]))('is in the list when the listing of its caller found it, although an older read did not and no read answers now: %s, %s', async (_name, _caller, write, options) => {
    const { inner, clock, store, hold, arm } = await overtakenIndex('before');
    const before = (await store.listGraphs()).sort();
    inner.beforeWrite = async () => { throw new Error('timed out'); };
    await expect(write(store)).rejects.toThrow('timed out');
    inner.beforeWrite = async () => {};
    const read = pause();
    inner.afterPresence = read.park;
    const earlier = store.listGraphs();
    await read.reached;
    clock.now = 1_000;
    arm();
    const reading = store.listGraphs(options);
    await hold.reached;
    read.release();
    expect((await earlier).sort()).toEqual(before);
    // The write reaches the store after that read, and before the listing reads it.
    await write(inner);
    inner.failPresence = true;
    hold.release();
    expect(await inner.held()).not.toEqual(before);
    expect((await reading).sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(2);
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

  type Indexed = Awaited<ReturnType<typeof indexed>>;

  /** Two writes that another write to their graph overtakes: an insert, whose graph is emptied, and a drop, whose graph is refilled. */
  async function overtaken({ inner, store }: Indexed, inserted: string, dropped: string): Promise<void> {
    const [insert, drop] = [pause(), pause()];
    inner.afterInsert = insert.park;
    inner.afterDrop = drop.park;
    const writing = [store.insert([q(inserted)]), store.dropGraph(dropped)];
    await Promise.all([insert.reached, drop.reached]);
    inner.afterInsert = inner.afterDrop = async () => {};
    await store.dropGraph(inserted);
    await store.insert([q(dropped)]);
    insert.release();
    drop.release();
    await Promise.all(writing);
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
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(inner.presenceReads).toBe(0);
    expect(inner.listings).toBe(2);
  });

  it('is settled by one read before the list answers when another write to its graph overtook it', async () => {
    const index = await indexed('urn:refilled');
    await overtaken(index, 'urn:contested', 'urn:refilled');
    const { inner, store } = index;
    expect(inner.presenceReads).toBe(0);
    expect(await store.listGraphsByPrefix('urn:contested')).toEqual([]);
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(await inner.held()).toEqual(['urn:kept', 'urn:refilled']);
    expect(inner.presenceReads).toBeLessThanOrEqual(2);
    expect(inner.listings).toBe(1);
  });

  it('leaves no empty graph listed when an insert finished before the drop reached the store and no read is answered', async () => {
    const { inner, store } = await indexed();
    const sent = pause();
    inner.beforeWrite = sent.park;
    const dropping = store.dropGraph('urn:contested');
    await sent.reached;
    inner.beforeWrite = async () => {};
    await store.insert([q('urn:contested')]);
    // The drop empties the graph after all. The index knows the insert, and cannot ask the store.
    inner.failPresence = true;
    sent.release();
    await dropping;
    expect(await store.listGraphsByPrefix('urn:contested')).toEqual([]);
    expect(await store.listGraphs()).toEqual(await inner.held());
    // One listing, because the read failed, and no more after it.
    expect(inner.listings).toBe(2);
  });

  it('is settled without a read by the next write to its graph', async () => {
    const index = await indexed('urn:refilled');
    await overtaken(index, 'urn:contested', 'urn:refilled');
    const { inner, store } = index;
    await store.insert([q('urn:contested', 'urn:other')]);
    await store.dropGraph('urn:refilled');
    expect((await store.listGraphs()).sort()).toEqual(['urn:contested', 'urn:kept']);
    expect(inner.presenceReads).toBe(0);
    expect(inner.listings).toBe(1);
  });

  it('is settled in a listing it finished during', async () => {
    const index = await indexed('urn:refilled');
    const { inner, store, clock } = index;
    const listed = pause();
    clock.now = 1_000;
    inner.afterListing = listed.park;
    const reading = store.listGraphs();
    await listed.reached;
    await overtaken(index, 'urn:contested', 'urn:refilled');
    listed.release();
    expect((await reading).sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(2);
  });

  it.each([1, 3])('has at most eight reads sent for its graphs, by %i readers at once', async (readers) => {
    const { inner, store } = await indexed();
    const sent = pause();
    inner.beforeWrite = sent.park;
    const inserting = store.insert(MANY.map((graph) => q(graph)));
    await sent.reached;
    inner.beforeWrite = async () => {};
    // The listing that this write asks for is published before the insert reaches the store.
    await store.update('DELETE WHERE { GRAPH <urn:absent> { ?s ?p ?o } }');
    await store.listGraphs();
    sent.release();
    await inserting;
    expect(inner.presenceReads).toBe(0);
    inner.beforePresence = () => turns(1);
    const lists = await Promise.all(Array.from({ length: readers }, () => store.listGraphs()));
    const held = await inner.held();
    for (const listed of lists) expect(listed.sort()).toEqual(held);
    expect(held).toHaveLength(MANY.length + 1);
    expect(inner.presenceReads).toBe(MANY.length);
    expect(inner.presenceReadsAtOnce).toBe(8);
    expect(inner.listings).toBe(2);
  });

  it('reads nothing after a write of unknown scope, which has the store listed anyway', async () => {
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
    expect(await store.listGraphs()).toEqual(['urn:kept']);
    expect(inner.presenceReads).toBe(0);
    expect(inner.listings).toBe(2);
  });

  it('has the store listed once when other writes overtake every read of its graph', async () => {
    const index = await indexed('urn:refilled');
    await overtaken(index, 'urn:contested', 'urn:refilled');
    const { inner, store } = index;
    inner.afterPresence = async () => {
      // Each of them commits, and neither says which one came last.
      inner.losing = true;
      await store.insert([q('urn:contested')]).catch(() => {});
      await store.dropGraph('urn:contested').catch(() => {});
      await store.dropGraph('urn:refilled').catch(() => {});
      await store.insert([q('urn:refilled')]).catch(() => {});
      inner.losing = false;
    };
    expect((await store.listGraphs()).sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(2);
  });

  it('has no caller list the store twice while reads fail and more writes are lost', async () => {
    const { inner, store } = await indexed('urn:dropped');
    let lost = 0;
    const loseAnother = async () => {
      if (lost > 20) inner.failPresence = false;
      await lose(inner, () => store.insert([q(`urn:lost:${lost++}`)]));
    };
    inner.failPresence = true;
    inner.afterListing = loseAnother;
    await loseAnother();
    // Each listing has the writes that ended before its caller came, and another write is lost during it.
    for (const listings of [2, 3, 4]) {
      expect(await store.listGraphs()).toContain(`urn:lost:${listings - 2}`);
      expect(inner.listings).toBe(listings);
    }
  });

  it('keeps no caller reading while more writes are lost', async () => {
    const { inner, store } = await indexed();
    let lost = 0;
    const loseAnother = async () => { if (lost < 20) await lose(inner, () => store.insert([q(`urn:lost:${lost++}`)])); };
    await loseAnother();
    inner.afterPresence = loseAnother;
    expect(await store.listGraphs()).toContain('urn:lost:0');
    expect(inner.presenceReads).toBe(3);
    expect(inner.listings).toBe(1);
  });

  it('keeps no caller waiting for its read after that caller gave up', async () => {
    const index = await indexed('urn:refilled');
    await overtaken(index, 'urn:contested', 'urn:refilled');
    const { inner, store } = index;
    const read = pause();
    inner.beforePresence = read.park;
    const caller = new AbortController();
    const given = store.listGraphs({ signal: caller.signal, priority: 'ack' });
    const kept = store.listGraphs();
    await read.reached;
    expect(inner.lastPresenceOptions).toEqual({ priority: 'ack', source: 'graph-set-index.presence' });
    caller.abort(new Error('the caller gave up'));
    await expect(given).rejects.toThrow('the caller gave up');
    read.release();
    expect((await kept).sort()).toEqual(await inner.held());
    expect(inner.listings).toBe(1);
  });

  it('is not left out for a caller that joins reads which began before the write ended', async () => {
    const index = await indexed('urn:refilled', 'urn:later');
    await overtaken(index, 'urn:contested', 'urn:refilled');
    const { inner, store } = index;
    const read = pause();
    inner.beforePresence = read.park;
    const first = store.listGraphs();
    await read.reached;
    inner.losing = true;
    await expect(store.dropGraph('urn:later')).rejects.toThrow(LOST);
    const joining = store.listGraphs();
    await turns(2);
    read.release();
    await first;
    expect((await joining).sort()).toEqual(['urn:kept', 'urn:refilled']);
    expect(inner.listings).toBe(1);
  });

  it('leaves no required revision certified for a list that its read changes', async () => {
    const graphInventoryRevision = { key: 'urn:read-graph', revision: '1' };
    const { inner, store } = await indexed();
    const sent = pause();
    inner.beforeWrite = sent.park;
    const dropping = store.dropGraph('urn:contested');
    await sent.reached;
    inner.beforeWrite = async () => {};
    await store.insert([q('urn:contested')]);
    expect(await store.listGraphs({ graphInventoryRevision })).toContain('urn:contested');
    expect(inner.listings).toBe(2);
    sent.release();
    await dropping;
    expect(await store.listGraphs({ graphInventoryRevision })).toEqual(await inner.held());
    expect(inner.listings).toBe(3);
  });

  it('lets no older answer stand', async () => {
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
    dropped.release();
    await dropping;
    present.release();
    await deleting;
    expect(await store.listGraphs()).toEqual(['urn:kept']);
    expect(inner.listings).toBe(1);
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

  it('is not sent before there is a list, or for a delete that removed nothing', async () => {
    const inner = new OvertakenListingStore();
    const store = new GraphSetIndexStore(inner);
    await store.insert([q('urn:kept'), q('urn:kept', 'urn:other')]);
    await store.delete([q('urn:kept', 'urn:other')]);
    await store.listGraphs();
    expect(await store.deleteByPattern({ graph: 'urn:kept', subject: 'urn:none' })).toBe(0);
    expect(await store.deleteBySubjectPrefix('urn:kept', 'urn:none')).toBe(0);
    expect(inner.presenceReads).toBe(0);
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
  readonly listingFailsOneIn: number;
  /** One in so many writes of every kind commits and then loses its answer. */
  readonly answerLostOneIn: number;
  /** Whether some writes name no graph. */
  readonly unscoped: boolean;
  /** Whether some writes are replacements. If one loses its answer, every caller waits for a full listing. */
  readonly replacements: boolean;
}

/** Requests reach the store and answer after a random wait; some presence reads and listings fail, and some answers are lost. */
class SlowStore extends SentWritesStore {
  /** While it is healthy, every read and every listing is answered. */
  healthy = false;
  presenceFailures = 0;
  lastListingFailed = false;

  constructor(readonly random: (below: number) => number, readonly conditions: Conditions) { super(); }

  protected override async sent<T>(write: () => Promise<T>): Promise<T> {
    await turns(this.random(4));
    const result = await write();
    await turns(this.random(4));
    if (this.random(this.conditions.answerLostOneIn) === 0) throw new Error(LOST);
    return result;
  }

  override async hasGraph(graph: string, options?: QueryOptions) {
    const { presenceWait, presenceFailsOneIn } = this.conditions;
    await turns(this.random(presenceWait));
    const present = await super.hasGraph(graph, options);
    await turns(this.random(presenceWait));
    if (!this.healthy && this.random(presenceFailsOneIn) === 0) {
      this.presenceFailures++;
      throw new Error('presence read failed');
    }
    return present;
  }

  override async listGraphs(options?: QueryOptions) {
    await turns(this.random(this.conditions.listingWait));
    const graphs = await super.listGraphs(options);
    await turns(this.random(this.conditions.listingWait));
    this.lastListingFailed = !this.healthy && this.random(this.conditions.listingFailsOneIn) === 0;
    if (this.lastListingFailed) throw new Error(NO_LISTING);
    return graphs;
  }
}

/** Runs generated writes, readers and revalidations concurrently, and compares every settled answer with the store. */
async function runGenerated(seed: number, conditions: Conditions): Promise<SlowStore> {
  const random = randomFrom(seed);
  const inner = new SlowStore(random, conditions);
  const GRAPHS = Array.from({ length: conditions.graphs }, (_, index) => `urn:generated:${index}`);
  const clock = { now: 0 };
  const store = new GraphSetIndexStore(inner, {
    revalidateMs: 5, revalidate: random(2) === 0 ? 'background' : 'blocking', now: () => clock.now,
    revalidateFailureBackoffMs: 5, revalidateFailureMaxBackoffMs: 20,
  });
  const active = new Map<string, number>();
  const version = new Map<string, number>();
  /** The graphs that a write can have left in doubt: its answer was lost, or it overlapped another write to the graph. */
  const doubtful = new Set<string>();
  const pick = () => GRAPHS[random(GRAPHS.length)]!;
  const quad = (graph: string): Quad => q(graph, SUBJECTS[random(SUBJECTS.length)]);

  const write = async (graphs: readonly string[], work: () => Promise<unknown>) => {
    for (const graph of graphs) {
      if (active.get(graph)) doubtful.add(graph);
      active.set(graph, (active.get(graph) ?? 0) + 1);
      version.set(graph, (version.get(graph) ?? 0) + 1);
    }
    try { await work(); } catch (error) {
      expect((error as Error).message).toBe(LOST);
      for (const graph of graphs) doubtful.add(graph);
    } finally {
      for (const graph of graphs) active.set(graph, active.get(graph)! - 1);
    }
  };

  let commits = 0;
  /** An RFC-64 commit whose records are all new, so that it never conflicts. */
  const authorCommit = (graph: string) => {
    const commit = commits++;
    const created = (kind: string, graphUri: string) => {
      const record = { ...q(graphUri, `urn:commit:${kind}:${commit}`), predicate: `urn:commit:${kind}` };
      return { graphUri, subject: record.subject, predicate: record.predicate, expectedObject: null, expectedQuads: null, quads: [record] };
    };
    return authorCommitInput({
      sharedProjectionGraph: graph, sharedProjectionQuads: [quad(graph)],
      currentHead: created('head', HEAD_GRAPH), appliedSet: created('applied', STATE_GRAPH),
      subgraphMutationGeneration: created('subgraph', STATE_GRAPH), contextGraphMutationGeneration: created('context', STATE_GRAPH),
    });
  };

  /** One write of each kind to one graph; `meta` is a second one, for the kinds that name two. */
  const NAMED: ReadonlyArray<(graph: string, meta: string) => Promise<unknown>> = [
    (graph) => store.insert([quad(graph)]),
    (graph, meta) => store.insert([quad(graph), quad(meta)]),
    (graph) => store.delete([quad(graph)]),
    (graph) => store.deleteByPattern({ graph, subject: SUBJECTS[random(2)] }),
    (graph) => store.deleteByPatternWithoutCount({ graph }),
    (graph) => store.deleteBySubjectPrefix(graph, 'urn:s'),
    (graph) => store.dropGraph(graph),
    // Creates its target only if the source holds something, so it often matches nothing.
    (graph) => store.update(`INSERT { GRAPH <${graph}> { ?s ?p ?o } } WHERE { GRAPH <${pick()}> { ?s ?p ?o } }`, { touchedGraphs: [graph] }),
  ];
  const REPLACEMENTS: typeof NAMED = [
    (graph) => store.replaceGraph(graph, random(2) ? [quad(graph)] : []),
    (graph) => store.replaceSubject(graph, SUBJECTS[0]!, random(2) ? [q(graph, SUBJECTS[0])] : []),
    (graph) => store.replaceSubjectAndInsert(graph, SUBJECTS[0]!, [], random(2) ? [q(graph, SUBJECTS[1])] : []),
    (graph) => store.replaceSubjectProjection(new PreparedSubjectProjection({ graph, root: SUBJECTS[0]!, keepPredicates: [] }, [])),
    (graph, meta) => store.replaceGraphAndSubject(graph, [quad(graph)], meta, SUBJECTS[0]!, [q(meta, SUBJECTS[0])]),
    (graph, meta) => store.replaceAssetGroup([{
      graphUri: graph, graphQuads: [quad(graph)], metaGraphUri: meta, metadataSubject: SUBJECTS[0]!, metadataQuads: [q(meta, SUBJECTS[0])],
    }]),
    (graph) => store.rfc64AuthorCommitCasV1(authorCommit(graph)),
  ];
  const UNNAMED: ReadonlyArray<(graph: string) => Promise<unknown>> = [
    (graph) => store.update(`DELETE WHERE { GRAPH <${graph}> { ?s ?p ?o } }`),
    (graph) => store.query(`INSERT DATA { GRAPH <${graph}> { <${SUBJECTS[0]}> <urn:p> "v" } }`),
    () => store.deleteByPattern({ subject: SUBJECTS[0] }),
    () => store.deleteByPatternWithoutCount({ subject: SUBJECTS[1] }),
  ];
  const named = conditions.replacements ? [...NAMED, ...REPLACEMENTS] : NAMED;
  const writeSomething = () => {
    if (conditions.unscoped && random(8) === 0) return write(GRAPHS, () => UNNAMED[random(UNNAMED.length)]!(pick()));
    const graph = pick();
    const meta = GRAPHS[(GRAPHS.indexOf(graph) + 1) % GRAPHS.length]!;
    return write([graph, meta], () => named[random(named.length)]!(graph, meta));
  };

  const STRICT: readonly QueryOptions[] = [{ currentCatalog: true }, { graphInventoryRevision: { key: 'urn:read-graph', revision: '1' } }];

  /**
   * An answer must hold for every graph no write touched while it was read. There is one exception: while the store
   * answers neither presence reads nor listings, a caller gets the last list. So a list may differ only in a graph that
   * a write can have left in doubt, and only if a presence read failed during the call and the last listing failed as
   * well. A caller that asked for the current list or for a revision gets an error then, so its list may never differ.
   */
  const read = async () => {
    // Reads that fail in the turn in which a call comes are shared with it, but would not count as failed during it.
    await turns(1);
    const untouched = GRAPHS.filter((graph) => !active.get(graph)).map((graph) => [graph, version.get(graph)] as const);
    const strict = STRICT[random(6)];
    const { presenceFailures } = inner;
    let graphs: string[];
    try { graphs = await store.listGraphs(strict); } catch { return; }
    const unanswered = !strict && inner.presenceFailures > presenceFailures && inner.lastListingFailed;
    const held = await inner.held();
    for (const [graph, seen] of untouched) {
      if (version.get(graph) !== seen || (unanswered && doubtful.has(graph))) continue;
      const listed = graphs.includes(graph);
      expect(listed, `seed ${seed}: ${graph} ${listed ? 'listed though empty' : 'missing'}`).toBe(held.includes(graph));
    }
  };

  const worker = async (steps: number) => {
    for (let step = 0; step < steps; step++) {
      clock.now += random(3);
      const kind = random(10);
      if (kind < 7) await writeSomething();
      else if (kind < 9) await read();
      else await store.hasGraph(pick()).catch(() => false);
    }
  };

  for (let round = 0; round < 6; round++) {
    await Promise.all([worker(12), worker(12), worker(12), worker(12)]);
    // Nothing is in flight, so this compares every graph.
    await read();
    // With the clock turned back nothing is due either: only the maintained index, a presence read, or a listing that
    // a write asked for, answers.
    const { now } = clock;
    clock.now = -1;
    inner.healthy = true;
    expect((await store.listGraphs()).sort(), `seed ${seed}, round ${round}`).toEqual(await inner.held());
    doubtful.clear();
    inner.healthy = false;
    clock.now = now;
  }
  return inner;
}

describe('generated concurrent writes', () => {
  it.each<[string, Omit<Conditions, 'unscoped' | 'replacements'> & { seeds: number }]>([
    ['quick presence reads', { seeds: 40, graphs: 6, presenceWait: 4, listingWait: 12, presenceFailsOneIn: 40, listingFailsOneIn: 30, answerLostOneIn: 12 }],
    // An answer can arrive during a listing that started after a write the answer missed, and that write's own read can fail.
    ['slow presence reads that often fail', { seeds: 100, graphs: 3, presenceWait: 16, listingWait: 24, presenceFailsOneIn: 3, listingFailsOneIn: 30, answerLostOneIn: 6 }],
  ])('leave the index equal to the store\'s own listing, with %s', async (_name, { seeds, ...conditions }) => {
    for (let seed = 1; seed <= seeds; seed++) await runGenerated(seed, { ...conditions, unscoped: seed % 2 === 0, replacements: true });
  }, 120_000);

  it('leave the index wrong only while neither reads nor listings answer, when every write loses its answer', async () => {
    for (let seed = 1; seed <= 60; seed++) {
      await runGenerated(seed, {
        graphs: 6, presenceWait: 6, listingWait: 12, presenceFailsOneIn: 2, listingFailsOneIn: 2, answerLostOneIn: 1, unscoped: false, replacements: false,
      });
    }
  }, 120_000);
});
