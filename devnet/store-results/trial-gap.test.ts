// SPDX-License-Identifier: Apache-2.0
/** A graph read in pages from a node that keeps no rows of it, while one row goes and another one comes: does a round end as complete without all rows? */
import { it } from 'vitest';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { registerTestSyncHandler } from './_helpers/sync-responder.js';

const CG = 'gap-trial', GRAPH = `did:dkg:context-graph:${CG}`, names = ['b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
const row = (name: string): Quad => ({ graph: GRAPH, subject: `urn:row:${name}`, predicate: 'urn:value', object: `"${name}"` });
const say = (what: string, value: unknown) => process.stderr.write(`LOOK gap ${what} ${JSON.stringify(value)}\n`);
it('one row goes and one comes between two pages', async () => {
  for (const [gone, come] of [['b', 'z'], ['b', 'hh'], ['h', 'a'], ['c', 'a'], ['g', 'z'], ['b', undefined], [undefined, 'a']] as const) {
    const store = new OxigraphStore();
    await store.insert(names.map(row));
    const peer = registerTestSyncHandler(store, { snapshotBudget: { maxRows: 100, maxBytesEstimate: 1_000_000, maxSnapshotRows: 1, maxSnapshotBytesEstimate: 1_000_000 } });
    const got: string[] = []; let end = 'complete';
    for (let offset = 0; offset < 12; offset += 2) {
      if (offset === 4) { if (gone) await store.delete([row(gone)]); if (come) await store.insert([row(come)]); }
      const answer = await peer.invoke({ contextGraphId: CG, includeSharedMemory: false, phase: 'data', offset, limit: 2, syncSessionId: 'one' } as never).then((bytes: any) => (typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes)), (e: Error) => `ERROR ${e.message.slice(0, 160)}`);
      if (answer.startsWith('ERROR') || answer.startsWith('#')) { end = `ended at ${offset}: ${answer.slice(0, 160)}`; break; }
      const page = [...answer.matchAll(/"([a-z]+)" /g)].map((m) => m[1]!);
      if (page.length === 0) break;
      got.push(...page);
    }
    const both = names.filter((name) => name !== gone);
    say(`-${gone ?? ''} +${come ?? ''}`, { end, got: got.join(''), missing: both.filter((name) => !got.includes(name)).join(''), twice: got.filter((name, i) => got.indexOf(name) !== i).join('') });
    await store.close();
  }
}, 120_000);
