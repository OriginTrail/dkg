// Trial only, never committed: how long a node needs to read one asset of a private graph for a member, page by page.
import { it } from 'vitest';
import { OxigraphStore, createTripleStore, mayReadExactGraphInLargeAnswers } from '@origintrail-official/dkg-storage';
import { buildExactGraphPagePlan, readRowsPageFromExactGraphPlan, rememberExactGraphReturnedPrefix } from '../src/sync/responder/exact-graph-reader.js';
import { ExactPageSessionReader } from '../src/sync/responder/exact-page-reader.js';

const say = (line: string) => process.stderr.write(`TAKE ${line}\n`);
const URL_ = process.env['TAKE_URL'], KIND = process.env['TAKE_KIND'] ?? 'sparql-http';
const LIMITS = { maxRows: 200_000, maxBytesEstimate: 96 * 1024 * 1024 };

it('sender', async () => {
  const store = (URL_ ? await createTripleStore({ backend: KIND, options: KIND === 'blazegraph' ? { url: URL_ } : { queryEndpoint: `${URL_}/query`, updateEndpoint: `${URL_}/update` } } as any)
    : new OxigraphStore()) as OxigraphStore;
  if (URL_) for (const g of await store.listGraphs()) await store.dropGraph(g);
  for (const n of (process.env['TAKE_SIZES'] ?? '500,2000,8000').split(',').map(Number)) {
    const graph = `did:dkg:context-graph:0xabc/private-members-only/_verifiable_memory/${n}`;
    const quads = Array.from({ length: n }, (_, i) => ({ subject: `urn:entity:${Math.floor(i / 8)}`, predicate: `urn:predicate:p${i % 8}`, object: `"value ${i} of a row that is about as long as a usual one"`, graph }));
    for (let at = 0; at < n; at += 5_000) await store.insert(quads.slice(at, at + 5_000));
    let asked = 0;
    let large: boolean | undefined;
    const query = store.query.bind(store);
    const counted = Object.assign(Object.create(store), { query: (...a: Parameters<typeof query>) => { asked += 1; return query(...a); } });
    const plan = await buildExactGraphPagePlan(counted, [graph], async () => true, undefined, new Map([[graph, n]]), 'page-only');
    const reader = new ExactPageSessionReader({ totalRows: plan.totalRows,
      readRows: (offset, limit, maxResponseBytes, signal) => readRowsPageFromExactGraphPlan(counted, plan, offset, limit, { ...LIMITS, maxPageResponseBytes: maxResponseBytes }, signal),
      mostRowsPerRead: async (offset: number) => {
        if (process.env['TAKE_OLD']) return 64;
        if (n - offset <= 64) return n - offset;
        large ??= await mayReadExactGraphInLargeAnswers(counted, graph);
        return large ? n - offset : 64;
      },
      rememberReturnedPrefix: (offset, rows) => rememberExactGraphReturnedPrefix(plan, offset, rows) } as any);
    asked = 0;
    const began = performance.now();
    let offset = 0, pages = 0, slowest = 0;
    const seen = new Set<string>();
    while (offset < n) {
      const at = performance.now();
      const { rows } = await reader.read({ offset, limit: Number(process.env['TAKE_PAGE'] ?? 8_192), maxBytes: 4 * 1024 * 1024 });
      slowest = Math.max(slowest, performance.now() - at); pages += 1;
      for (const r of rows) seen.add(`${r.s} ${r.p} ${r.o}`);
      offset += rows.length;
      if (rows.length === 0) break;
    }
    say(`${KIND}${URL_ ? '' : ' (embedded)'} ${n} triples: ${(performance.now() - began).toFixed(0)} ms, ${pages} pages, slowest ${slowest.toFixed(0)} ms, ${asked} questions to the store, ${seen.size} different rows`);
    await store.dropGraph(graph);
  }
  await store.close();
}, 280_000);
