import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { BlazegraphStore, OxigraphStore, type GraphWriteRevisionSource, type Quad } from '@origintrail-official/dkg-storage';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';

export type CountWrites = GraphWriteRevisionSource['getWriteRevision'];

/** Confirmed assets of a public graph in a store that is asked over HTTP. */
export async function publicAssetsInStore(assetCount: number, rows: number, countWrites?: CountWrites) {
  const contextGraphId = 'exact-batch-public';
  const items = Array.from({ length: assetCount }, (_, n) => {
    const ual = `did:dkg:hardhat:31337/0x00000000000000000000000000000000000000ab/${n + 1}`;
    const graph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1));
    const data: Quad[] = Array.from({ length: rows }, (_, i) => ({ graph, subject: `urn:batch:asset:${n}:row:${i}`,
      predicate: 'urn:batch:value', object: JSON.stringify(`${'public repeated value '.repeat(8)}${createHash('sha256').update(`${n}:${i}`).digest('hex')}`) }));
    const root = computeFlatKCRootV10(data, []);
    const meta = generateGraphKnowledgeAssetMetadata({ ual, contextGraphId, assertionGraph: graph, assertionVersion: '1', merkleRoot: root,
      publisherPeerId: 'fixture-core', accessPolicy: 'public', timestamp: new Date(0), publicTripleCount: rows, privateTripleCount: 0 },
      { status: 'confirmed', confirmation: { kind: 'finalized-materialization', provenance: { batchId: (0xabn << 96n) | BigInt(n + 1), materializedVersion: { blockNumber: 123, txIndex: 0 } } } });
    return { ual, graph, root, data, meta, kaId: (0xabn << 96n) | BigInt(n + 1) };
  }).sort((a, b) => a.ual.localeCompare(b.ual));
  const backing = new OxigraphStore();
  await backing.insert(items.flatMap(item => [...item.data, ...item.meta]));
  function cell(value: string) {
    if (!value.startsWith('"')) return { type: 'uri', value };
    const match = /^("(?:[^"\\]|\\.)*")(?:(?:\^\^<([^>]+)>)|@([\w-]+))?$/.exec(value);
    if (!match) throw new Error('Invalid fixture literal');
    return { type: 'literal', value: JSON.parse(match[1]!), ...(match[2] ? { datatype: match[2] } : {}), ...(match[3] ? { 'xml:lang': match[3] } : {}) };
  }
  const server = createServer(async (req, res) => {
    try {
      const pieces: Buffer[] = []; let bytes = 0;
      for await (const piece of req) { bytes += piece.length; if (bytes > 1_048_576) throw new Error('Fixture request limit'); pieces.push(Buffer.from(piece)); }
      const result = await backing.query(Buffer.concat(pieces).toString('utf8'));
      if (result.type !== 'bindings') throw new Error('Fixture SELECT only');
      res.setHeader('Content-Type', 'application/sparql-results+json');
      res.end(JSON.stringify({ head: { vars: Object.keys(result.bindings[0] ?? {}) }, results: { bindings: result.bindings.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, cell(value)]))) } }));
    } catch { res.statusCode = 500; res.end('fixture-query-failure'); }
  });
  // Server and client share this loop: when it is busy for five seconds, the server closes a connection the client is about to use.
  server.keepAliveTimeout = 0;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Fixture server absent');
  const store = new BlazegraphStore(`http://127.0.0.1:${address.port}/sparql`);
  if (countWrites) Object.assign(store, { getWriteRevision: countWrites });
  return { contextGraphId, items, backing, store, async close() {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await backing.close();
  } };
}
