// SPDX-License-Identifier: Apache-2.0

/**
 * One share that the store does not take must not keep the others of a round
 * away. It is left out, noted once with its asset, and tried again later.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contextGraphWorkspaceGraphUri } from '@origintrail-official/dkg-core';
import { generateShareMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { emptySharedMemorySyncResult } from '../src/sync/shared-memory-diagnostics.js';
import { recordSharedMemorySyncError } from '../src/sync/requester/shared-memory-error-accounting.js';
import { noteShareLeftOut, SharesLeftOutError } from '../src/sync/requester/shares-left-out.js';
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

  it.each([['half an escape pair', String.raw`"party \uD83C"`], ['an escape without its digits', String.raw`"\uZZZZ"`]])(
    'is left out for %s, and everything else arrives', async (_reason, object) => {
      const store = openStore(), offered = served(object), warnings: string[] = [];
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

it('is noted again for another reason, with a text of limited length, and after a thousand others', () => {
  const { contextGraphId, refused } = served('"noted"');
  const share = parseGraphScopedSwmRecoveryDescriptors({ contextGraphId, metaQuads: refused.meta })[0]!;
  const warn = vi.fn();
  for (const reason of [new Error('one'), new Error('one'), 'two', new Error('x'.repeat(5_000))]) noteShareLeftOut(warn, contextGraphId, share, reason);
  expect(warn).toHaveBeenCalledTimes(3);
  expect(warn.mock.calls[2]![0].length).toBeLessThan(600);
  for (let other = 0; other < 1_000; other += 1) noteShareLeftOut(() => {}, `${contextGraphId}-${other}`, share, 'one');
  noteShareLeftOut(warn, contextGraphId, share, new Error('one'));
  expect(warn).toHaveBeenCalledTimes(4);
});
