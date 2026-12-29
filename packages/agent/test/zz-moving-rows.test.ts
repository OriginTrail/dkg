import { describe, it } from 'vitest';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { linesFromNquads, registerTestSyncHandler } from './_helpers/sync-responder.js';
import { openLaneStore } from './_helpers/lane-store.js';

// Rows come and go while a peer gets a graph in pages. Every row that is there from the first page to the last has to
// arrive exactly once, or the transfer has to end as changed.
const say = (text: string): void => { console.log(`RESULT ${process.env['STORE']} ${text}`); };
const random = (seed: number) => { let a = seed >>> 0; return (below: number): number => {
  a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below); }; };
const SHAPES: Record<string, (id: string, n: number, name: string) => Quad> = {
  entities: (id, n, graph) => ({ graph, subject: `urn:e:${n % 97}`, predicate: `urn:p:${n % 3}`, object: [`"v${id}"`, `"v${id}"@en`, `urn:v${id}`, `"v${id}"^^<urn:kind>`][n % 4]! }),
  list: (id, n, graph) => ({ graph, subject: 'urn:list', predicate: 'urn:item', object: [`"v${id}"`, `"v${id}"@de`, `urn:v${id}`][n % 3]! }),
  'few entities': (id, n, graph) => ({ graph, subject: `urn:e:${n % 3}`, predicate: 'urn:item', object: `"v${id}"` }),
  'blank nodes': (id, n, graph) => ({ graph, subject: n % 4 === 0 ? `urn:e:${n % 5}` : `_:b${n % 61}`, predicate: `urn:p:${n % 2}`, object: `"v${id}"` }),
};
const idOf = (line: string): string => /v(\d+)/.exec(line)![1]!;

async function transfer(store: TripleStore, cg: string, shape: string, seed: number, busy: number): Promise<string> {
  const below = random(seed), graph = `did:dkg:context-graph:${cg}/context/1`, limit = 1 + below(6);
  const make = (): [string, Quad] => { const n = below(100_000); const id = String(n).padStart(5, '0'); return [id, SHAPES[shape]!(id, below(1_000_000), graph)]; };
  const there = new Map<string, Quad>();
  while (there.size < 12 + below(30)) { const [id, quad] = make(); there.set(id, quad); }
  await store.insert([...there.values()]);
  const always = new Set(there.keys()), ever = new Set(there.keys());
  const peer = registerTestSyncHandler(store, { syncPageSize: limit,
    snapshotBudget: { maxRows: 1_000, maxBytesEstimate: 10_000_000, maxSnapshotRows: 1, maxSnapshotBytesEstimate: 10_000_000 } });
  const page = async (offset: number): Promise<string[]> => linesFromNquads(await peer.invoke({
    contextGraphId: cg, includeSharedMemory: false, phase: 'data', offset, limit, syncSessionId: `seed ${seed}` }));
  const got: string[] = [];
  let changes = 0;
  try {
    for (;;) {
      const some = await page(got.length);
      got.push(...some.map(idOf));
      if (some.length < limit) break;
      if (below(100) >= busy) continue;
      const pairs = 1 + below(2);
      for (let i = 0; i < pairs; i++) {
        // Mostly as many go as come: the number of rows then tells nothing.
        const goes = below(10) > 0, comes = below(10) > 0;
        if (goes) {
          const ids = [...there.keys()], id = ids[below(ids.length)]!, { object } = there.get(id)!;
          await store.deleteByPattern({ graph, object }); there.delete(id); always.delete(id); changes++;
        }
        if (comes) { const [id, quad] = make(); if (!ever.has(id)) { await store.insert([quad]); there.set(id, quad); ever.add(id); changes++; } }
      }
    }
  } catch (error) {
    const text = String((error as Error).message);
    if (/plan changed|cursor|expired/i.test(text)) return 'ended as changed';
    return `other error: ${text.slice(0, 80)}`;
  }
  const times = new Map<string, number>(); for (const id of got) times.set(id, (times.get(id) ?? 0) + 1);
  const missing = [...always].filter(id => !times.has(id)).length, twice = [...times.values()].filter(n => n > 1).length;
  if (missing || twice) return `COMPLETE BUT WRONG${missing ? ' (missing)' : ''}${twice ? ' (twice)' : ''}`;
  return changes ? 'complete and right, with changes' : 'complete and right, nothing changed';
}

describe('rows come and go during a transfer', () => {
  it.each(Object.keys(SHAPES).flatMap(shape => [30, 100].map(busy => [shape, busy] as const)))('%s, changes after %i of 100 pages', async (shape, busy) => {
    const { store, close } = await openLaneStore();
    const ends = new Map<string, number>();
    try {
      for (let seed = 1; seed <= 150; seed++) {
        const end = await transfer(store, `moving-${busy}-${seed}`, shape, seed * 7919 + busy, busy);
        ends.set(end, (ends.get(end) ?? 0) + 1);
      }
    } finally { await close(); }
    say(`${shape}, changes after ${busy} of 100 pages | ${[...ends].sort().map(([end, n]) => `${end}: ${n}`).join(' | ')}`);
  }, 600_000);

  it.each(['one goes before and one comes after', 'one comes before and one goes after', 'nothing'])('answers cut to their size limit: %s', async (what) => {
    const { store, close } = await openLaneStore();
    try {
      const cg = 'long-rows', graph = `did:dkg:context-graph:${cg}/context/1`;
      const row = (n: number): Quad => ({ graph, subject: `urn:e:${String(n).padStart(4, '0')}`, predicate: 'urn:text', object: `"v${String(n).padStart(4, '0')} ${'x'.repeat(60_000)}"` });
      for (let n = 10; n < 210; n += 25) await store.insert(Array.from({ length: 25 }, (_, i) => row(n + i)));
      const peer = registerTestSyncHandler(store, { syncPageSize: 500,
        snapshotBudget: { maxRows: 1_000, maxBytesEstimate: 100_000_000, maxSnapshotRows: 1, maxSnapshotBytesEstimate: 100_000_000 } });
      const got: string[] = [], sizes: number[] = [];
      let end = 'complete';
      try {
        for (;;) {
          const some = linesFromNquads(await peer.invoke({ contextGraphId: cg, includeSharedMemory: false, phase: 'data', offset: got.length, limit: 500,
            syncSessionId: 'long rows', pageMode: 'byte-budget-v1', pageRowsHint: 512 } as Parameters<typeof peer.invoke>[0]));
          if (some.length === 0) break;
          got.push(...some.map(idOf)); sizes.push(some.length);
          if (sizes.length === 1 && what !== 'nothing') {
            const [goes, comes] = what.startsWith('one goes') ? [15, 999] : [205, 1];
            await store.deleteByPattern({ graph, subject: `urn:e:${String(goes).padStart(4, '0')}` });
            await store.insert([row(comes)]);
          }
        }
      } catch (error) { end = /plan changed|cursor|expired/i.test(String((error as Error).message)) ? 'ended as changed' : `other error: ${String((error as Error).message).slice(0, 80)}`; }
      const stays = Array.from({ length: 200 }, (_, i) => String(10 + i).padStart(4, '0')).filter(id => what === 'nothing' || id !== (what.startsWith('one goes') ? '0015' : '0205'));
      const missing = stays.filter(id => !got.includes(id)), twice = got.filter((id, i) => got.indexOf(id) !== i);
      say(`cut answers, ${what} | pages of ${sizes.join(', ')} rows | ${end} | missing ${missing.length} | twice ${twice.length}`);
    } finally { await close(); }
  }, 600_000);
});
