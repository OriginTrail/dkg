// SPDX-License-Identifier: Apache-2.0

/**
 * One share that the store does not take must not keep the others of a round
 * away. It is left out, noted once with its asset, and tried again later.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contextGraphWorkspaceGraphUri } from '@origintrail-official/dkg-core';
import { generateShareMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, StoreOperationTimeoutError, type Quad } from '@origintrail-official/dkg-storage';
import { emptySharedMemorySyncResult } from '../src/sync/shared-memory-diagnostics.js';
import { recordSharedMemorySyncError } from '../src/sync/requester/shared-memory-error-accounting.js';
import { noteShareLeftOut, SharesLeftOutError } from '../src/sync/requester/shares-left-out.js';
import { SnapshotImportRound } from '../src/sync/requester/snapshot-import-round.js';
import { tryToWrite } from '../src/sync/requester/store-trial-write.js';
import { createSwmRecoveryMutationRuntimeV1 } from '../src/sync/requester/swm-recovery-apply.js';
import { parseGraphScopedSwmRecoveryDescriptors } from '../src/sync/graph-scoped-swm-recovery.js';
import { CATCH_UP_LANES, type ServedShares } from './_helpers/catch-up-lanes.js';
import { swmFixtures } from './swm-descriptor-fixtures.js';

let graphs = 0;
const open: OxigraphStore[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((store) => store.close())); });

/** Three shares of one graph, the middle one with `object`, and an entity share of the older kind. */
function served(object: string) {
  const contextGraphId = `refused-share-${graphs += 1}`;
  const fx = swmFixtures(contextGraphId);
  const [first, refused, last] = ['"first"', object, '"last"'].map((value, index) => fx.share({
    version: 1, operationId: `op-${index}`, marker: 'x', ual: `did:dkg:otp:20430/0x1111111111111111111111111111111111111111/${index + 1}`,
    payload: [{ subject: `urn:asset:${index}`, predicate: 'urn:says', object: value, graph: '' }],
  })) as [ReturnType<typeof fx.share>, ReturnType<typeof fx.share>, ReturnType<typeof fx.share>];
  const entity: Quad = { subject: 'urn:entity', predicate: 'urn:says', object: '"entity"', graph: contextGraphWorkspaceGraphUri(contextGraphId) };
  const entityMeta = generateShareMetadata({
    shareOperationId: 'entity', contextGraphId, rootEntities: [entity.subject], publisherPeerId: 'peer-source', timestamp: new Date(0),
  }, fx.metaGraph);
  const shares = [first, refused, last];
  const round: ServedShares = {
    meta: [...shares.flatMap(({ meta }) => meta), ...entityMeta], entity, files: new Map(shares.map(({ digest, payload }) => [digest, payload])),
  };
  return { contextGraphId, metaGraph: fx.metaGraph, first, refused, last, entity, entityMeta, round };
}

const HALF_A_PAIR = String.raw`"party \uD83C"`;
const takesHalfAPair = (store: OxigraphStore) => store.replaceGraph('urn:probe', [{ subject: 'urn:a', predicate: 'urn:p', object: HALF_A_PAIR, graph: 'urn:probe' }])
  .then(() => true, () => false);
/** As the embedded store does by itself. */
function refuseHalfAPair(store: OxigraphStore) {
  const write = store.replaceGraph.bind(store);
  store.replaceGraph = async (graph, quads, options) => {
    if (quads.some(({ object }) => object === HALF_A_PAIR)) throw new Error('half a pair is not a character');
    return write(graph, quads, options);
  };
}
const openStore = () => { const store = new OxigraphStore(); open.push(store); return store; };
const count = async (store: OxigraphStore, { graph, subject }: { graph: string; subject?: string }) => {
  const rows = await store.query(`SELECT ?p WHERE { GRAPH <${graph}> { ${subject ? `<${subject}>` : '?s'} ?p ?o } }`);
  return rows.type === 'bindings' ? rows.bindings.length : -1;
};

describe.each(Object.entries(CATCH_UP_LANES))('a share that the store refuses, %s', (lane, catchUp) => {
  const roundOf = async (store: OxigraphStore, { contextGraphId, round }: ReturnType<typeof served>, warn: (message: string) => void) => {
    if (lane === 'catch-up of shared memory') return expect(await catchUp(store, contextGraphId, round, warn)).toMatchObject({ incomplete: 1 });
    return expect(catchUp(store, contextGraphId, round, warn)).rejects.toThrow('1 share(s) could not be stored; everything else of the round is stored');
  };

  it.each([['half an escape pair', HALF_A_PAIR], ['an escape without its digits', String.raw`"\uZZZZ"`]])(
    'is left out for %s, and everything else arrives', async (_reason, object) => {
      const store = openStore(), offered = served(object), warnings: string[] = [];
      // Blazegraph takes half a pair: the next case says what becomes of it there.
      if (object === HALF_A_PAIR) refuseHalfAPair(store);
      for (let round = 0; round < 3; round += 1) await roundOf(store, offered, (message) => warnings.push(message));
      const { metaGraph, first, refused, last, entity, entityMeta } = offered;
      for (const share of [first, last]) {
        expect(await count(store, { graph: share.assertionGraph })).toBe(1);
        expect(await count(store, { graph: metaGraph, subject: share.headSubject })).toBeGreaterThan(0);
      }
      expect(await count(store, { graph: entity.graph, subject: entity.subject })).toBe(1);
      expect(await count(store, entityMeta[0]!)).toBe(entityMeta.length);
      expect(await count(store, { graph: refused.assertionGraph })).toBe(0);
      expect(await count(store, { graph: metaGraph, subject: refused.headSubject })).toBe(0);
      const notes = warnings.filter((message) => message.includes('is left out'));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain(`version 1 of ${refused.headSubject.split('#')[0]} `);
    });

  it('with half an escape pair is held as it was served and written once by a store that takes it', async () => {
    const store = openStore(), offered = served(HALF_A_PAIR), warnings: string[] = [];
    if (!await takesHalfAPair(store)) return expect(await count(store, { graph: 'urn:probe' })).toBe(0);
    const replace = vi.spyOn(store, 'replaceGraph');
    const rounds: unknown[] = [];
    for (let round = 0; round < 3; round += 1) {
      rounds.push(await catchUp(store, offered.contextGraphId, offered.round, (message) => warnings.push(message)).then(({ incomplete }) => incomplete, String));
    }
    const graph = offered.refused.assertionGraph;
    const rows = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
    const held = rows.type === 'quads' ? rows.quads.map(({ object }) => object) : [];
    // All of it in one comparison, so that a failure says what this store does.
    expect({ rounds, held, writes: replace.mock.calls.filter(([written]) => written === graph).length, warnings })
      .toEqual({ rounds: [0, 0, 0], held: [HALF_A_PAIR], writes: 1, warnings: [] });
  });

  it('arrives in a later round when the store takes it, and nothing else is written again', async () => {
    const store = openStore(), offered = served('"later"');
    const write = store.replaceGraph.bind(store);
    const replace = vi.spyOn(store, 'replaceGraph').mockImplementation(async (graph, ...rest) => {
      if (graph === offered.refused.assertionGraph) throw new Error('not now');
      return write(graph, ...rest);
    });
    await roundOf(store, offered, () => {});
    replace.mockClear().mockImplementation(write);
    expect(await catchUp(store, offered.contextGraphId, offered.round)).toMatchObject({ incomplete: 0 });
    expect(await count(store, { graph: offered.refused.assertionGraph })).toBe(1);
    expect(await count(store, { graph: offered.metaGraph, subject: offered.refused.headSubject })).toBeGreaterThan(0);
    expect(replace.mock.calls.map(([graph]) => graph)).toEqual([offered.refused.assertionGraph]);
  });
});

const privateRound = CATCH_UP_LANES['recovery of a private graph']!;
const TRIAL = 'urn:dkg:internal:atomic-graph-replace:trial';
/** The trial writes from now on. `answers` says how each of them ends, and nothing said is as the store itself does. */
function trialsOf(store: OxigraphStore, ...answers: Array<Error | undefined>) {
  const update = store.update.bind(store), trials: string[] = [];
  vi.spyOn(store, 'update').mockImplementation(async (sparql, options) => {
    if (!sparql.includes(TRIAL)) return update(sparql, options);
    const answer = answers[trials.push(sparql) - 1];
    if (answer) throw answer;
    return update(sparql, options);
  });
  return trials;
}
const tooSlow = () => new StoreOperationTimeoutError({ operation: 'update', timeoutMs: 1, backend: 'test' });
/** The store does not take the content of these shares. Gives what it was asked to write of them. */
function refuseContentOf(store: OxigraphStore, shares: ReadonlyArray<{ assertionGraph: string }>, reason = 'refused') {
  const write = store.replaceGraph.bind(store), asked: string[] = [];
  vi.spyOn(store, 'replaceGraph').mockImplementation(async (graph, ...rest) => {
    if (!shares.some(({ assertionGraph }) => assertionGraph === graph)) return write(graph, ...rest);
    asked.push(graph);
    throw new Error(reason);
  });
  return asked;
}

describe('a small trial write after a refusal', () => {
  it('ends the round at the first share when the store takes no writes', async () => {
    const store = openStore(), offered = served('"full"'), warnings: string[] = [];
    const asked = refuseContentOf(store, [offered.first, offered.refused, offered.last], 'disk is full');
    const trials = trialsOf(store, new Error('disk is full'));
    await expect(privateRound(store, offered.contextGraphId, offered.round, (message) => warnings.push(message))).rejects.toThrow(/^disk is full$/);
    expect([asked.length, trials.length, warnings]).toEqual([1, 1, []]);
  });

  it('is made once for each share that was refused, none without one, and leaves nothing', async () => {
    const store = openStore(), offered = served('"two of three"');
    const trials = trialsOf(store);
    refuseContentOf(store, [offered.first, offered.last]);
    await expect(privateRound(store, offered.contextGraphId, offered.round)).rejects.toThrow('2 share(s) could not be stored');
    expect(trials).toHaveLength(2);
    expect(await count(store, { graph: TRIAL })).toBe(0);
    expect(await count(store, { graph: offered.refused.assertionGraph })).toBe(1);
    vi.mocked(store.replaceGraph).mockRestore();
    expect(await privateRound(store, offered.contextGraphId, offered.round)).toMatchObject({ incomplete: 0 });
    expect(trials).toHaveLength(2);
  });

  it('that takes too long does not end the round, while something is stored in between', async () => {
    const store = openStore(), offered = served('"slow"');
    const trials = trialsOf(store, tooSlow(), tooSlow());
    refuseContentOf(store, [offered.first, offered.last]);
    await expect(privateRound(store, offered.contextGraphId, offered.round)).rejects.toThrow('2 share(s) could not be stored');
    expect(trials).toHaveLength(2);
    expect(await count(store, { graph: offered.refused.assertionGraph })).toBe(1);
  });

  it('ends the round when it takes too long twice with nothing stored in between', async () => {
    const store = openStore(), offered = served('"too slow"');
    const trials = trialsOf(store, tooSlow(), tooSlow());
    const asked = refuseContentOf(store, [offered.first, offered.refused, offered.last], 'took too long');
    await expect(privateRound(store, offered.contextGraphId, offered.round)).rejects.toThrow(/^took too long$/);
    expect([asked.length, trials.length]).toEqual([2, 2]);
  });

  it('goes through the stores that a recovery really uses', async () => {
    const store = openStore(), trials = trialsOf(store);
    const { store: recoveryStore } = createSwmRecoveryMutationRuntimeV1({ store, recordDrops: () => undefined, invalidateListContextGraphsCache: () => undefined });
    await new SnapshotImportRound(store, 'trial').recoveryStore(recoveryStore).tryToWrite!();
    expect(trials).toHaveLength(1);
    await expect(tryToWrite({})).rejects.toThrow('no way to try a write');
  });
});

describe.each(Object.entries(CATCH_UP_LANES))('an entity share of the older kind, %s', (lane, catchUp) => {
  const textsOf = async (store: OxigraphStore, { graph, subject }: Quad) => {
    const rows = await store.query(`SELECT ?o WHERE { GRAPH <${graph}> { <${subject}> ?p ?o } }`);
    return rows.type === 'bindings' ? rows.bindings.map(({ o }) => o).sort() : [];
  };
  const offerOf = (object: string) => {
    const offered = served('"beside it"');
    return { ...offered, round: { ...offered.round, entity: { ...offered.entity, object } } };
  };

  it('arrives with its emoji from an author whose store gives escapes', async () => {
    const store = openStore(), { contextGraphId, entity, round } = offerOf(String.raw`"new \uD83C\uDF89"`);
    for (let n = 0; n < 2; n += 1) expect(await catchUp(store, contextGraphId, round)).toMatchObject({ incomplete: 0 });
    expect(await textsOf(store, entity)).toEqual(['"new \u{1F389}"']);
  });

  it('that the store does not take leaves the held copy here', async () => {
    const store = openStore(), { contextGraphId, entity, round } = offerOf(String.raw`"new \uZZZZ"`);
    await store.insert([{ ...entity, object: '"held"' }]);
    expect(await catchUp(store, contextGraphId, round).then(({ incomplete }) => incomplete, () => 1)).toBe(1);
    expect(await textsOf(store, entity)).toEqual(['"held"']);
    expect(await count(store, { graph: TRIAL })).toBe(0);
  });

  it('with half an escape pair takes the place of the held copy, or leaves it here, as the trial write says', async () => {
    const store = openStore(), { contextGraphId, entity, round } = offerOf(HALF_A_PAIR);
    await store.insert([{ ...entity, object: '"held"' }]);
    // The trial is an update and the rows go in by an insert. Blazegraph reads the two in different ways.
    const taken = await tryToWrite(store, [HALF_A_PAIR]).then(() => true, () => false);
    const end = await catchUp(store, contextGraphId, round).then(({ incomplete }) => incomplete, String);
    const texts = await textsOf(store, entity);
    expect(texts, `neither copy is here; the trial write was ${taken ? 'taken' : 'refused'}, and the round ended with ${end}`).not.toEqual([]);
    // The catch-up of shared memory adds rows and takes none away.
    const replaced = lane === 'recovery of a private graph' ? [HALF_A_PAIR] : ['"held"', HALF_A_PAIR];
    expect({ taken, texts }).toEqual({ taken, texts: taken ? replaced : ['"held"'] });
  });
});

it('ends the recovery round as before when the store does not answer at all', async () => {
  const store = openStore(), offered = served('"last words"'), warnings: string[] = [];
  vi.spyOn(store, 'replaceGraph').mockImplementation(async () => {
    vi.spyOn(store, 'query').mockRejectedValue(new Error('store is away'));
    throw new Error('store went away');
  });
  await expect(CATCH_UP_LANES['recovery of a private graph']!(store, offered.contextGraphId, offered.round, (message) => warnings.push(message)))
    .rejects.toThrow('store went away');
  expect(warnings).toEqual([]);
});

it('counts what a round stored beside a share that it left out, and does not pause the peer', () => {
  const result = emptySharedMemorySyncResult();
  const recovered = {
    replacedRoots: 0, replacedGraphs: 2, insertedDataQuads: 5, insertedMetaQuads: 7, droppedDataTriples: 1, alreadyHeldGraphs: 3,
    readySnapshots: 3, totalSnapshots: 3, completed: true as const,
  };
  expect(recordSharedMemorySyncError(result, new SharesLeftOutError(1, recovered))).toBe(false);
  expect(result).toMatchObject({
    insertedTriples: 12, insertedDataTriples: 5, insertedMetaTriples: 7, droppedDataTriples: 1, alreadyHeldAssets: 3,
    failedPhases: 1, failedPeers: 0, backoffWorthyFailures: 0,
  });
  recordSharedMemorySyncError(result, new SharesLeftOutError(1, { ...recovered, alreadyHeldGraphs: undefined }));
  expect(result).toMatchObject({ insertedTriples: 24, alreadyHeldAssets: 3, failedPhases: 2 });
});

it('is noted again for another reason, with a text of limited length, and after a thousand others a day later', () => {
  const { contextGraphId, refused } = served('"noted"');
  const share = parseGraphScopedSwmRecoveryDescriptors({ contextGraphId, metaQuads: refused.meta })[0]!;
  // Far enough ahead that nothing noted before counts.
  let now = Date.now() + 10 * 24 * 60 * 60_000;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const warn = vi.fn();
    for (const reason of [new Error('one'), new Error('one'), 'two', new Error('x'.repeat(5_000))]) noteShareLeftOut(warn, contextGraphId, share, reason);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[2]![0].length).toBeLessThan(600);
    // More shares than are remembered, in three rounds: their lines don't come again in each.
    const others = vi.fn();
    for (let round = 0; round < 3; round += 1) {
      for (let other = 0; other < 1_500; other += 1) noteShareLeftOut(others, `${contextGraphId}-${other}`, share, 'one');
    }
    const lines = others.mock.calls.length;
    expect(lines).toBeLessThanOrEqual(1_001);
    expect(others.mock.calls.at(-1)![0]).toContain('the next ones are not listed until');
    now += 25 * 60 * 60_000;
    noteShareLeftOut(others, `${contextGraphId}-1499`, share, 'one');
    expect(others).toHaveBeenCalledTimes(lines + 1);
  } finally { clock.mockRestore(); }
});
