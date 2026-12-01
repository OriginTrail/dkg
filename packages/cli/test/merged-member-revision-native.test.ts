// SPDX-License-Identifier: Apache-2.0
import { beforeAll, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLayer, readGraphIri, readScope } from '@origintrail-official/dkg-core';
import {
  createManagedOxigraphSparqlStoreV1, ReadGraphStore, GraphSetIndexStore,
  readGraphBackendRuntime, readGraphStateReset, readGraphStateRowQuery, parseReadGraphStateRows, CURRENT_READ_GRAPH_VERSIONS,
  workingMemoryIdentityRule, type ReadGraphStateRow,
} from '@origintrail-official/dkg-storage';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { startOxigraphServer } from '../src/daemon/oxigraph-server.js';
import { resolveOxigraphBinary } from '../src/daemon/oxigraph-binary.js';
import { freePort } from './fixtures/oxigraph-server-real-fixture.js';

let binaryPath = process.env.DKG_OXIGRAPH_TEST_BINARY;
beforeAll(async () => {
  binaryPath ??= (await resolveOxigraphBinary({ cacheDir: join(tmpdir(), 'dkg-required-oxigraph-test-binary'), log: () => {} })).path;
}, 120_000);

// LOAD holds the real RocksDB update transaction after its initial snapshot. No timing-based
// overlap, mocked query answers, or in-memory engine pretending to offer weaker isolation.
it.each(['new member', 'recreated member'])('refreshes a warm merged catalog after overlapping commits to a %s', async kind => {
  const location = await mkdtemp(join(tmpdir(), 'oxi-member-revision-'));
  const port = await freePort();
  const handle = await startOxigraphServer({ binaryPath: binaryPath!, location, port, queryTimeoutS: 30,
    readyTimeoutMs: 10_000, readyIntervalMs: 50, stopGraceMs: 2_000, log: () => {} });
  const connect = () => createManagedOxigraphSparqlStoreV1({ queryEndpoint: `http://127.0.0.1:${port}/query`,
    updateEndpoint: `http://127.0.0.1:${port}/update`, timeout: 20_000 });
  const raw = [connect(), connect(), connect()];
  const [reader, fast, slow] = raw.map(store => new ReadGraphStore(store, readGraphBackendRuntime(undefined), 'sparql-http'));
  const id = 'native-membership';
  const readGraph = readGraphIri({ scope: readScope(id), layer: MemoryLayer.VerifiableMemory });
  const row: ReadGraphStateRow = { readGraph, state: 'ready', generation: 7, memberRevision: 1,
    memberRevisionWitnesses: ['initial'], ...CURRENT_READ_GRAPH_VERSIONS };
  const graph = (n: number) => `did:dkg:context-graph:${id}/_verifiable_memory/0xaa/${n}`;
  const quads = (n: number, g = graph(n)) => [
    { graph: g, subject: `urn:product:${n}`, predicate: 'urn:type', object: 'urn:Product' },
    { graph: g, subject: `urn:product:${n}`, predicate: 'urn:price', object: `"${n}"` },
  ];
  const engine = new DKGQueryEngine(new GraphSetIndexStore(reader!, { revalidateMs: 3_600_000 }), { readGraphs: {
    keeps: () => true, state: g => reader!.runtime.mirror.get(g),
    identity: workingMemoryIdentityRule({ defaultAgentAddress: '0x' + 'ab'.repeat(20), peerId: '12D3KooWNativeMembership' }),
  } });
  const ask = async () => (await engine.query('SELECT ?p WHERE { ?p <urn:type> <urn:Product> GRAPH ?g { ?p <urn:price> ?price } }',
    { contextGraphId: id, view: 'verifiable-memory', semantics: 'merged' })).bindings.map(b => b.p).sort();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (_request, response) => {
    enter(); await gate; response.writeHead(200, { 'content-type': 'text/turtle' }); response.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing gate address');
  let pending: Promise<void> | undefined;
  try {
    await raw[1]!.update!(readGraphStateReset(row));
    for (const layer of [reader!, fast!, slow!]) layer.runtime.mirror.set(row);
    await fast!.insert(quads(1));
    expect(await ask()).toEqual(['urn:product:1']);
    const target = kind === 'new member' ? graph(2) : graph(1);
    pending = slow!.update!(
      `INSERT DATA { GRAPH <${target}> { <urn:product:2> <urn:type> <urn:Product>; <urn:price> "2" } }; `
      + `LOAD <http://127.0.0.1:${address.port}/> INTO GRAPH <urn:member-revision:gate>`,
      { writtenGraphs: [target, 'urn:member-revision:gate'] },
    );
    // Attach rejection handling immediately; the awaited pending promise below still exposes failures.
    void pending.catch(() => {});
    await Promise.race([entered, pending.then(() => { throw new Error('Update completed before the transaction gate'); })]);
    if (kind === 'new member') {
      await fast!.insert(quads(3));
      await fast!.insert(quads(4));
      expect(await ask()).toEqual(['urn:product:1', 'urn:product:3', 'urn:product:4']);
    } else {
      await fast!.dropGraph(graph(1));
      expect(await ask()).toEqual([]);
    }
    release(); await pending;
    const readRow = async () => {
      const result = await raw[0]!.query(readGraphStateRowQuery(readGraph));
      expect(result.type).toBe('bindings');
      return parseReadGraphStateRows(result.type === 'bindings' ? result.bindings : []).rows[0]!;
    };
    expect((await readRow()).memberRevision).toBe(kind === 'new member' ? 4 : 3);
    expect((await readRow()).memberRevisionWitnesses).toHaveLength(2);
    expect(await ask()).toEqual(kind === 'new member'
      ? ['urn:product:1', 'urn:product:2', 'urn:product:3', 'urn:product:4'] : ['urn:product:2']);
    expect(await ask()).toEqual(kind === 'new member'
      ? ['urn:product:1', 'urn:product:2', 'urn:product:3', 'urn:product:4'] : ['urn:product:2']);
    await fast!.insert(quads(5));
    expect((await readRow()).memberRevision).toBe(kind === 'new member' ? 5 : 4);
    expect((await readRow()).memberRevisionWitnesses).toHaveLength(1);
    expect(await ask()).toEqual(kind === 'new member'
      ? ['urn:product:1', 'urn:product:2', 'urn:product:3', 'urn:product:4', 'urn:product:5'] : ['urn:product:2', 'urn:product:5']);
  } finally {
    release();
    try { await pending; } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await Promise.all(raw.map(store => store.close()));
      await handle.stop(); await rm(location, { recursive: true, force: true });
    }
  }
}, 45_000);
