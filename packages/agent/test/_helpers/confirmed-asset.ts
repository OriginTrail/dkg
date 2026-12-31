// SPDX-License-Identifier: Apache-2.0
import { MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';

type Row = Omit<Quad, 'graph'>;

/** A published asset of a public graph: its triples, and the metadata that a node keeps about it. */
export function confirmedAsset(contextGraphId: string, number: number, rows: number, rowOf: (index: number) => Row = index => ({
  subject: `urn:owner:${String(index).padStart(String(rows - 1).length, '0')}`, predicate: 'urn:value', object: `"${index}"`,
})) {
  const assetUal = `did:dkg:hardhat:31337/0x00000000000000000000000000000000000000ab/${number}`;
  const graph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(assetUal, 1));
  const payload: Quad[] = Array.from({ length: rows }, (_, index) => ({ ...rowOf(index), graph }));
  const metadata = generateGraphKnowledgeAssetMetadata({
    ual: assetUal, contextGraphId, assertionGraph: graph, assertionVersion: '1',
    merkleRoot: computeFlatKCRootV10(payload, []), publisherPeerId: 'publisher',
    accessPolicy: 'public', timestamp: new Date(0), publicTripleCount: payload.length, privateTripleCount: 0,
  }, { status: 'confirmed', confirmation: { kind: 'transaction', provenance: {
    txHash: `0x${'11'.repeat(32)}`, batchId: BigInt(number), blockNumber: 1, blockTimestamp: 0,
    publisherAddress: '0x00000000000000000000000000000000000000ab', chainId: '31337',
  } } });
  return { assetUal, graph, payload, metadata };
}
