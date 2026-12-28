// SPDX-License-Identifier: Apache-2.0

/**
 * Before a catalog head advances, the copies of the author's other finalized
 * assets are asked for again, a hundred in one request. This asks a real
 * Blazegraph: the counts of a hundred graphs come from one UNION of subqueries.
 */
import { MemoryLayer, contextGraphLayerUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import {
  computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata, readConfirmedGraphKnowledgeAssetMetadataEnvelope,
} from '@origintrail-official/dkg-publisher';
import { BlazegraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FinalizedVmHeldCopyMemoryV1, type FinalizedVmHeldCopyV1 } from '../src/rfc64/finalized-vm-held-copy-memory-v1.js';
import { RFC64_VM_AUTHOR as AUTHOR, rfc64VmPackKaId, rfc64VmUal } from '../test/support/rfc64-finalized-vm-placement-fixture.js';

const BLAZEGRAPH_URL = process.env.BLAZEGRAPH_TEST_URL;
const CG = `held-copies-live-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
/** Two requests, the second one not full. */
const NUMBERS = Array.from({ length: 120 }, (_, index) => index + 1);
/** Every other asset is in a sub-graph. */
const subGraphOf = (number: number) => (number % 2 === 0 ? 'research' : undefined);
const graphOf = (number: number) => contextGraphLayerUri(CG, MemoryLayer.VerifiableMemory, AUTHOR, number, subGraphOf(number));
/** One to three triples. */
const contentOf = (number: number): Quad[] => Array.from({ length: 1 + number % 3 }, (_, line) => ({
  subject: `urn:test:${CG}:${number}`, predicate: 'urn:test:value', object: `"${line}"`, graph: graphOf(number),
}));
const rootOf = (number: number) => ethers.hexlify(computeFlatKCRootV10(contentOf(number).map((quad) => ({ ...quad, graph: '' })), []));
const copyOf = (number: number): FinalizedVmHeldCopyV1 => ({
  contextGraphId: CG, ual: rfc64VmUal(BigInt(number)), kaId: rfc64VmPackKaId(BigInt(number)),
  assertionVersion: '1', assertionRoot: rootOf(number), subGraphName: undefined, anySubGraph: true,
});

describe('held copies of finalized assets (live Blazegraph)', () => {
  let store: BlazegraphStore;

  beforeAll(async () => {
    if (!BLAZEGRAPH_URL) throw new Error('BLAZEGRAPH_TEST_URL is required for the live Blazegraph suite');
    store = new BlazegraphStore(BLAZEGRAPH_URL);
    await store.insert(NUMBERS.flatMap((number) => [
      ...contentOf(number),
      ...generateGraphKnowledgeAssetMetadata({
        contextGraphId: CG, ual: rfc64VmUal(BigInt(number)), merkleRoot: ethers.getBytes(rootOf(number)), publisherPeerId: 'peer',
        accessPolicy: 'ownerOnly', allowedPeers: [], timestamp: new Date('2026-07-22T08:00:00.000Z'), assertionVersion: '1',
        authorAddress: AUTHOR, publicTripleCount: contentOf(number).length, privateTripleCount: 0, assertionGraph: graphOf(number),
        ...(subGraphOf(number) ? { subGraphName: subGraphOf(number) } : {}),
      }, {
        status: 'confirmed',
        confirmation: {
          kind: 'finalized-materialization',
          provenance: { batchId: BigInt(rfc64VmPackKaId(BigInt(number))), materializedVersion: { blockNumber: 123, txIndex: 0 } },
        },
      }),
    ]));
  });

  afterAll(async () => {
    if (!store) return;
    for (const graph of [contextGraphMetaUri(CG), ...NUMBERS.map(graphOf)]) await store.dropGraph(graph).catch(() => {});
    await store.close().catch(() => {});
  });

  it('are told from changed and removed ones in two requests for each hundred', async () => {
    const memory = new FinalizedVmHeldCopyMemoryV1();
    const copies = NUMBERS.map(copyOf);
    for (const copy of copies) {
      const stored = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId: CG, ual: copy.ual });
      if (stored.state !== 'confirmed') throw new Error(`no confirmed record of ${copy.ual}`);
      memory.remember(copy, stored.envelope);
    }
    const heldNumbers = async () => {
      const held = await memory.stillHeld(store, copies);
      return NUMBERS.filter((_number, index) => held.has(copies[index]!));
    };

    const start = performance.now();
    expect(await heldNumbers()).toEqual(NUMBERS);
    // The node's store requests end after 30 seconds; other work on the graph waits for this one.
    expect(performance.now() - start).toBeLessThan(5_000);

    // One triple less, one more, and a graph that is gone: in both requests.
    await store.delete([contentOf(7)[0]!]);
    await store.insert([{ ...contentOf(110)[0]!, object: '"one more"' }]);
    await store.dropGraph(graphOf(119));
    expect(await heldNumbers()).toEqual(NUMBERS.filter((number) => ![7, 110, 119].includes(number)));
  });
});
