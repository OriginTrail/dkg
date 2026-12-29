// SPDX-License-Identifier: Apache-2.0

/**
 * Whether finalized copies that were proved once are still the same: their records are compared and their
 * triples counted, for many assets in one question. Runs on Blazegraph, too, which counts in its own way.
 */
import { MemoryLayer, contextGraphLayerUri } from '@origintrail-official/dkg-core';
import {
  generateGraphKnowledgeAssetMetadata, readConfirmedGraphKnowledgeAssetMetadataEnvelope,
} from '@origintrail-official/dkg-publisher';
import type { Quad, QueryResult } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it } from 'vitest';

import { FinalizedVmHeldCopyMemoryV1, type FinalizedVmHeldCopyV1 } from '../src/rfc64/finalized-vm-held-copy-memory-v1.js';
import { openLaneStore } from './_helpers/lane-store.js';
import {
  RFC64_VM_AUTHOR as AUTHOR, RFC64_VM_CONTEXT_GRAPH_NAME as GRAPH, rfc64VmPackKaId, rfc64VmUal,
} from './support/rfc64-finalized-vm-placement-fixture.js';

/** An asset that was proved: how many triples its record names, and how many its graph holds now. */
interface Asset { readonly named: number; readonly stored: number }
const whole = (triples: number): Asset => ({ named: triples, stored: triples });
const ROOT = `0x${'11'.repeat(32)}`;
const graphOf = (number: number): string => contextGraphLayerUri(GRAPH, MemoryLayer.VerifiableMemory, AUTHOR, number);

let close: () => Promise<unknown> = async () => undefined;
afterEach(() => close());

async function proved(assets: readonly Asset[]) {
  const lane = await openLaneStore();
  const { store } = lane;
  close = lane.close;
  const quads = assets.flatMap(({ named, stored }, index): Quad[] => {
    const graph = graphOf(index + 1);
    const content = Array.from({ length: stored }, (_, k) => ({ subject: `urn:test:${index}`, predicate: 'urn:test:value', object: `"value ${k}"`, graph }));
    return [...content, ...generateGraphKnowledgeAssetMetadata({
      contextGraphId: GRAPH, ual: rfc64VmUal(BigInt(index + 1)), merkleRoot: ethers.getBytes(ROOT), publisherPeerId: 'peer', accessPolicy: 'ownerOnly',
      allowedPeers: [], timestamp: new Date('2026-07-22T08:00:00.000Z'), assertionVersion: '1', authorAddress: AUTHOR, assertionGraph: graph,
      publicTripleCount: named,
      ...(named > 0 ? { privateTripleCount: 0 } : { privateTripleCount: 2, privateMerkleRoot: ethers.getBytes(ROOT) }),
    }, {
      status: 'confirmed',
      confirmation: {
        kind: 'finalized-materialization',
        provenance: { batchId: BigInt(rfc64VmPackKaId(BigInt(index + 1))), materializedVersion: { blockNumber: 123, txIndex: 0 } },
      },
    })];
  });
  await store.insert(quads);
  const memory = new FinalizedVmHeldCopyMemoryV1();
  const copies = await Promise.all(assets.map(async (_asset, index): Promise<FinalizedVmHeldCopyV1> => {
    const number = BigInt(index + 1);
    const copy = {
      contextGraphId: GRAPH, ual: rfc64VmUal(number), kaId: rfc64VmPackKaId(number), assertionVersion: '1', assertionRoot: ROOT,
      subGraphName: undefined, anySubGraph: false,
    };
    const record = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId: GRAPH, ual: copy.ual });
    if (record.state !== 'confirmed') throw new Error(`no confirmed record of ${copy.ual}`);
    memory.remember(copy, record.envelope);
    return copy;
  }));
  const query = store.query.bind(store);
  /** For each count request, how many graphs it names and how many of its selects count. */
  const requests: { graphs: number; selects: number }[] = [];
  let answer = (result: QueryResult) => result;
  store.query = async (sparql, options) => {
    const result = await query(sparql, options);
    if (options?.source !== 'rfc64-finalized-vm-held-copy-count') return result;
    requests.push({ graphs: new Set(sparql.match(/<did:[^>]+>/gu)).size, selects: sparql.match(/COUNT\(/gu)!.length });
    return answer(result);
  };
  return {
    requests,
    answersWith: (change: typeof answer) => { answer = change; },
    /** The numbers of the assets whose copy is still the one that was proved. */
    stillHeld: async () => {
      const held = await memory.stillHeld(store, copies);
      return copies.flatMap((copy, index) => (held.has(copy) ? [index + 1] : []));
    },
  };
}

describe('the question which proved copies are still the same', () => {
  it('counts a hundred assets with one select, and notices each that has a triple less or more', async () => {
    const assets = Array.from({ length: 150 }, (_, index) => whole(index % 7 + 1));
    assets[2] = { named: 3, stored: 2 };
    assets[7] = { named: 1, stored: 2 };
    assets[149] = { named: 3, stored: 0 };
    const node = await proved(assets);
    expect(await node.stillHeld()).toEqual(Array.from(assets, (_, index) => index + 1).filter(number => ![3, 8, 150].includes(number)));
    expect(node.requests).toEqual([{ graphs: 100, selects: 1 }, { graphs: 50, selects: 1 }]);
  });

  it('counts an asset of more than ten thousand triples by itself', async () => {
    const node = await proved([whole(2), whole(10_001), { named: 10_001, stored: 10_000 }, whole(10_000)]);
    expect(await node.stillHeld()).toEqual([1, 2, 4]);
    expect(node.requests).toEqual([{ graphs: 2, selects: 1 }, { graphs: 2, selects: 2 }]);
  });

  it('counts two million triples at most in one request, or one larger asset', async () => {
    const node = await proved([900_000, 900_000, 900_000, 3_000_000, 1, 1].map(named => ({ named, stored: 1 })));
    expect(await node.stillHeld()).toEqual([5, 6]);
    expect(node.requests.map(({ graphs }) => graphs)).toEqual([2, 1, 1, 2]);
  });

  it('takes a copy without a count in the answer for one that is not held', async () => {
    const node = await proved([whole(1), whole(1), whole(1)]);
    node.answersWith(result => (result.type === 'bindings' ? { ...result, bindings: result.bindings.filter(row => row['g'] !== graphOf(2)) } : result));
    expect(await node.stillHeld()).toEqual([1, 3]);
  });

  it('holds an asset without public triples as long as its graph has none', async () => {
    const node = await proved([{ named: 0, stored: 0 }, { named: 0, stored: 1 }, whole(1)]);
    expect(await node.stillHeld()).toEqual([1, 3]);
  });
});
