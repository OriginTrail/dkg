// SPDX-License-Identifier: Apache-2.0
/** Whether a node writes a published asset again that it holds already, when it gets the same asset several times. */
import { afterEach, it, vi } from 'vitest';
import { MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import * as materialization from '../src/sync/requester/graph-scoped-materialization.js';

const CG = 'held-trial', XSD = 'http://www.w3.org/2001/XMLSchema#';
const say = (what: string, value: unknown) => process.stderr.write(`LOOK held ${what} ${JSON.stringify(value)}\n`);
const open: OxigraphStore[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(open.splice(0).map((store) => store.close())); });
const VALUES: Record<string, string[]> = {
  'plain texts': ['"one"', '"two"@en'], 'an integer': [`"5"^^<${XSD}integer>`], 'a time with milliseconds': [`"2026-11-19T08:00:00.000Z"^^<${XSD}dateTime>`],
  'a time without them': [`"2026-11-19T08:00:00Z"^^<${XSD}dateTime>`], 'a double 1.5': [`"1.5"^^<${XSD}double>`], 'a double 1.0E0': [`"1.0E0"^^<${XSD}double>`], 'a decimal 1.50': [`"1.50"^^<${XSD}decimal>`],
  letters: ['"café \u{1F389}"'], 'two forms of a moment': [`"2026-11-19T08:00:00Z"^^<${XSD}dateTime>`, `"2026-11-19T08:00:00.000Z"^^<${XSD}dateTime>`],
};
it('the same asset five times', async () => {
  let number = 0;
  for (const [name, objects] of Object.entries(VALUES)) {
    const store = new OxigraphStore(); open.push(store);
    const ual = `did:dkg:hardhat:31337/0x00000000000000000000000000000000000000ab/${number += 1}`;
    const assertionGraph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1));
    const dataQuads: Quad[] = objects.map((object) => ({ subject: 'urn:row', predicate: 'urn:value', object, graph: assertionGraph }));
    const metaGraph = `did:dkg:context-graph:${CG}/_meta`, merkleRoot = computeFlatKCRootV10(dataQuads, []);
    const made = (receivedAt: number) => ({ merkleRootHex: ethers.hexlify(merkleRoot), contextGraphId: CG, ual, assertionVersion: 1n, assertionGraph, metaGraph, dataQuads,
      metadataQuads: generateGraphKnowledgeAssetMetadata({ ual, contextGraphId: CG, assertionGraph, assertionVersion: '1', merkleRoot, publisherPeerId: 'publisher', accessPolicy: 'public', timestamp: new Date(receivedAt),
        publicTripleCount: dataQuads.length, privateTripleCount: 0 }, { status: 'confirmed', confirmation: { kind: 'transaction', provenance: { txHash: `0x${'11'.repeat(32)}`, batchId: BigInt(number), blockNumber: 1, blockTimestamp: 0,
        publisherAddress: '0x00000000000000000000000000000000000000ab', chainId: '31337' } } }).filter(({ subject }) => subject === ual) });
    const writes: string[] = [];
    for (const method of ['replaceGraphAndSubject', 'replaceGraph', 'insert', 'update'] as const) { const real = (store[method] as any).bind(store); vi.spyOn(store, method as any).mockImplementation(async (...args: any[]) => { writes.push(method); return real(...args); }); }
    const recover = (materialization as any).recoverVerifiedGraphScopedAsset ?? materialization.materializeVerifiedGraphScopedAsset, rounds: string[] = [];
    for (let round = 0; round < 5; round += 1) {
      writes.length = 0;
      const end = await recover({ store, asset: made(round * 1_000 + (round % 2 ? 0 : 5)) }).then((v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v)), (e: Error) => `error ${e.message.slice(0, 160)}`);
      rounds.push(`${end}:${writes.join('+') || 'no write'}`);
    }
    const read = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${assertionGraph}> { ?s ?p ?o } }`), held = read.type === 'quads' ? read.quads : [];
    say(name, { rounds, held: held.map(({ object }) => object), root: ethers.hexlify(computeFlatKCRootV10(held.map((q) => ({ ...q, graph: assertionGraph })), [])) === ethers.hexlify(merkleRoot) });
  }
}, 120_000);
