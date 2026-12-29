// Trial: how long the question which proved copies are still the same takes, on a real store.
import { MemoryLayer, contextGraphLayerUri } from '@origintrail-official/dkg-core';
import { generateGraphKnowledgeAssetMetadata, readConfirmedGraphKnowledgeAssetMetadataEnvelope } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, createTripleStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { it } from 'vitest';
import { FinalizedVmHeldCopyMemoryV1 } from '../src/rfc64/finalized-vm-held-copy-memory-v1.js';
import { RFC64_VM_AUTHOR as AUTHOR, rfc64VmPackKaId, rfc64VmUal } from './support/rfc64-finalized-vm-placement-fixture.js';

const URL_ = process.env['TAKE_URL'], KIND = process.env['TAKE_KIND'] ?? 'sparql-http';
const NAME = URL_ ? (KIND === 'blazegraph' ? 'blazegraph' : 'oxigraph-server') : 'embedded';
const ROOT = `0x${'11'.repeat(32)}`;
const middle = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

it('takes the time', async () => {
  const store = (URL_ ? await createTripleStore({ backend: KIND, options: KIND === 'blazegraph' ? { url: URL_ } : { queryEndpoint: `${URL_}/query`, updateEndpoint: `${URL_}/update` } } as any) : new OxigraphStore());
  const put = async (quads: Quad[]) => { for (let at = 0; at < quads.length; at += 20_000) await store.insert(quads.slice(at, at + 20_000)); };
  for (const [count, size] of [[300, 5], [300, 100], [100, 1_000], [100, 10_000], [20, 20_000]] as const) {
    const cg = `held-${count}-${size}`;
    const graph = (n: number) => contextGraphLayerUri(cg, MemoryLayer.VerifiableMemory, AUTHOR, n);
    const asset = (n: number): Quad[] => [
      ...Array.from({ length: size }, (_, k) => ({ subject: `urn:held:${n}:${k % 50}`, predicate: 'urn:held:value', object: `"value ${k}"`, graph: graph(n) })),
      ...generateGraphKnowledgeAssetMetadata({
        contextGraphId: cg, ual: rfc64VmUal(BigInt(n)), merkleRoot: ethers.getBytes(ROOT), publisherPeerId: 'peer', accessPolicy: 'ownerOnly',
        allowedPeers: [], timestamp: new Date('2026-07-22T08:00:00.000Z'), assertionVersion: '1', authorAddress: AUTHOR,
        publicTripleCount: size, privateTripleCount: 0, assertionGraph: graph(n),
      }, { status: 'confirmed', confirmation: { kind: 'finalized-materialization', provenance: { batchId: BigInt(rfc64VmPackKaId(BigInt(n))), materializedVersion: { blockNumber: 123, txIndex: 0 } } } }),
    ];
    const present = process.env['TAKE_PRESENT'] === '1';
    if (!present) for (let n = 1; n <= count; n += 1) await put(asset(n));
    const memory = new FinalizedVmHeldCopyMemoryV1();
    const copies = [];
    for (let n = 1; n <= count; n += 1) {
      const copy = { contextGraphId: cg, ual: rfc64VmUal(BigInt(n)), kaId: rfc64VmPackKaId(BigInt(n)), assertionVersion: '1', assertionRoot: ROOT, subGraphName: undefined, anySubGraph: false };
      const record = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId: cg, ual: copy.ual });
      if (record.state !== 'confirmed') throw new Error(`no record of ${n}`);
      memory.remember(copy, record.envelope);
      copies.push(copy);
    }
    const query = store.query.bind(store);
    const spent = { all: [] as number[], counts: [] as number[], requests: 0 };
    let counting = 0, requests = 0;
    store.query = async (sparql, options) => {
      const at = performance.now();
      const result = await query(sparql, options);
      if (options?.source === 'rfc64-finalized-vm-held-copy-count') { counting += performance.now() - at; requests += 1; }
      return result;
    };
    let held = 0;
    for (let round = 0; round < 5; round += 1) {
      counting = 0; requests = 0;
      const at = performance.now();
      held = (await memory.stillHeld(store, copies)).size;
      spent.all.push(performance.now() - at); spent.counts.push(counting); spent.requests = requests;
    }
    store.query = query;
    process.stderr.write(`TAKE ${NAME} ${count} assets of ${size}: held ${held}, all ${middle(spent.all).toFixed(0)} ms, of these counting ${middle(spent.counts).toFixed(0)} ms in ${spent.requests} requests\n`);
  }
  await store.close();
}, 1_500_000);
