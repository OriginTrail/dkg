// Trial only, never committed: how long a node needs to answer a peer's request for a graph's shared memory.
import { createHash } from 'node:crypto';
import { it } from 'vitest';
import { OxigraphStore, createTripleStore, type Quad } from '@origintrail-official/dkg-storage';
import { registerSyncHandler } from '../src/sync/responder/sync-handler.js';
import type { SyncRequestEnvelope } from '../src/sync/auth/request-build.js';

const say = (line: string) => process.stderr.write(`TAKE ${line}\n`);
const URL_ = process.env['TAKE_URL'], KIND = process.env['TAKE_KIND'] ?? 'sparql-http';
const O = 'http://dkg.io/ontology/', X = 'http://www.w3.org/2001/XMLSchema#', TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const AUTHOR = '0x00000000000000000000000000000000000000ab';

it('answers', async () => {
  const store = (URL_ ? await createTripleStore({ backend: KIND, options: KIND === 'blazegraph' ? { url: URL_ } : { queryEndpoint: `${URL_}/query`, updateEndpoint: `${URL_}/update` } } as any)
    : new OxigraphStore()) as OxigraphStore;
  for (const [n, shape] of (process.env['TAKE_SHAPES'] ?? '1x2000,1x8000,24x8000,300x100,1000x5,3000x10,500x5x200').split(',').entries()) {
    if (URL_) for (const g of await store.listGraphs()) await store.dropGraph(g);
    const [shares, rowsEach, older = 0] = shape.split('x').map(Number) as [number, number, number?];
    const id = `shared-${n}`, swm = `did:dkg:context-graph:${id}/_shared_memory`, meta = `${swm}_meta`;
    const quads: Quad[] = [];
    const add = (graph: string, subject: string, predicate: string, object: string) => quads.push({ graph, subject, predicate, object });
    const now = `${new Date().toISOString().slice(0, 10)}T00:00:01.123Z`;
    for (let i = 1; i <= shares; i++) {
      const ual = `did:dkg:hardhat:31337/${AUTHOR}/${i}`, op = `urn:dkg:share:${id}:op-${i}`, head = `${ual}#dkg-swm-head`, graph = `${swm}/${AUTHOR}/${i}`;
      add(meta, op, TYPE, `${O}WorkspaceOperation`);
      add(meta, op, `${O}publishedAt`, `"${now}"^^<${X}dateTime>`);
      add(meta, op, `${O}contextGraphId`, `"${id}"`);
      for (const subject of [op, head]) {
        add(meta, subject, `${O}shareOperationId`, `"op-${i}"`);
        add(meta, subject, `${O}contentScopeVersion`, `"2"^^<${X}integer>`);
        add(meta, subject, `${O}kaUal`, ual);
        add(meta, subject, `${O}assertionVersion`, `"1"^^<${X}integer>`);
      }
      add(meta, head, `${O}assertionGraph`, graph);
      for (let r = 0; r < rowsEach; r++) add(graph, `urn:entity:${i}:${Math.floor(r / 8)}`, `urn:predicate:p${r % 8}`, `"value ${r} of share ${i}, about as long as usual, café čaj 😀"`);
    }
    for (let i = 1; i <= older; i++) {
      const op = `urn:dkg:share:${id}:older-${i}`, root = `urn:older:${i}`;
      add(meta, op, TYPE, `${O}WorkspaceOperation`);
      add(meta, op, `${O}publishedAt`, `"${now}"^^<${X}dateTime>`);
      add(meta, op, `${O}rootEntity`, root);
      add(meta, op, `${O}contextGraphId`, `"${id}"`);
      add(meta, op, `${O}shareOperationId`, `"older-${i}"`);
      for (let r = 0; r < 3; r++) { add(swm, root, `urn:predicate:p${r}`, `"older ${i} ${r}"`); add(swm, `${root}/.well-known/genid/b${r}`, 'urn:predicate:q', `"inside ${i} ${r}"`); }
      add(swm, `urn:older:${i}:not-shared`, 'urn:predicate:p0', '"of an expired share"');
    }
    for (let at = 0; at < quads.length; at += 5_000) await store.insert(quads.slice(at, at + 5_000));
    const asked = new Map<string, number>(), took = new Map<string, number>();
    const query = store.query.bind(store);
    const counted = Object.assign(Object.create(store), { query: (sparql: string, options?: any) => {
      const source = String(options?.source ?? 'other').replace('sync.responder.', ''); asked.set(source, (asked.get(source) ?? 0) + 1);
      const at = performance.now();
      const answer = query(sparql, options);
      void Promise.resolve(answer).then(() => took.set(source, (took.get(source) ?? 0) + performance.now() - at), () => {});
      return answer;
    } });
    let handler!: (data: Uint8Array, peerId: string) => Promise<Uint8Array>;
    registerSyncHandler({ register: (_p: string, h: any) => { handler = h; }, protocolSync: '/origintrail/dkg/sync/1.0.0', syncDeniedResponse: 'sync-denied', syncPageSize: 5000,
      sharedMemoryTtlMs: 30 * 86_400_000, store: counted, peerId: 'self', parseSyncRequest: (data: Uint8Array) => JSON.parse(new TextDecoder().decode(data)) as SyncRequestEnvelope,
      authorizeSyncRequest: async () => true, logWarn: (_c: any, m: string) => say(`WARN ${m.slice(0, 200)}`), logDebug: () => {} } as any);
    for (const phase of ['data', 'meta'] as const) {
      const lines = new Set<string>(), inOrder = createHash('sha256');
      let first = 0, pages = 0, count = 0;
      asked.clear(); took.clear();
      const began = performance.now();
      for (let offset = 0; ;) {
        const at = performance.now();
        const out = new TextDecoder().decode(await handler(new TextEncoder().encode(JSON.stringify({ contextGraphId: id, offset, limit: 512, includeSharedMemory: true, phase, syncSessionId: `s-${n}` })), '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M'));
        if (offset === 0) first = performance.now() - at;
        const page = out.split('\n').filter(line => line.trim());
        pages += 1; count += page.length; offset += page.length;
        for (const line of page) { lines.add(line); inOrder.update(line); }
        if (page.length < (phase === 'data' ? 512 : 1)) break;
      }
      const digest = createHash('sha256').update([...lines].sort().join('\n')).digest('hex').slice(0, 8);
      say(`${KIND}${URL_ ? '' : ' (embedded)'} ${shape} ${phase}: first page ${first.toFixed(0)} ms, all ${(performance.now() - began).toFixed(0)} ms, ${pages} pages, ${count} rows, ${lines.size} different ${digest} in order ${inOrder.digest('hex').slice(0, 8)}; asked ${[...asked].map(([k, v]) => `${k} ${v}x ${(took.get(k) ?? 0).toFixed(0)}ms`).join(', ')}`);
    }
  }
  await store.close();
}, 600_000);
