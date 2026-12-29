/**
 * A large embedded store is saved graph by graph. Between two graphs it
 * answers reads, and every write waits, so that the file has the rows of one
 * moment.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import oxigraph from 'oxigraph';
import { OxigraphStore } from '../src/adapters/oxigraph.js';
import type { Quad } from '../src/triple-store.js';
import { authorCommitInput, seedOldState } from './rfc64-author-commit-cas-harness.js';

/** With `between` set, every store counts as large, and `between` runs in each pause. */
const save = vi.hoisted(() => ({ between: undefined as (() => Promise<void>) | undefined }));
vi.mock('../src/adapters/oxigraph-snapshot.js', async (importOriginal) => {
  const snapshot = await importOriginal<typeof import('../src/adapters/oxigraph-snapshot.js')>();
  return {
    ...snapshot,
    captureOxigraphSnapshot: ((store, fd, letReadsIn) => {
      const { between } = save;
      if (!between) return snapshot.captureOxigraphSnapshot(store, fd, letReadsIn);
      return snapshot.captureOxigraphSnapshot(store, fd, async () => { await between(); return letReadsIn(); }, 0);
    }) as typeof snapshot.captureOxigraphSnapshot,
  };
});

const dirs: string[] = [];
function newPath(): string {
  dirs.push(mkdtempSync(join(tmpdir(), 'dkg-save-between-')));
  return join(dirs.at(-1)!, 'store.nq');
}
afterEach(() => {
  save.between = undefined;
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const row = (graph: string, subject: string, object = '"old"'): Quad => ({ subject, predicate: 'urn:p', object, graph });
const linesOf = (path: string) => readFileSync(path, 'utf8').split('\n').filter(Boolean).sort();
const rowsOf = (store: OxigraphStore) => (store as unknown as { store: oxigraph.Store }).store.match().map(quad => `${quad.toString()} .`).sort();

/** Hold the next save in its first pause. */
function holdNextSave(): { paused: Promise<void>; goOn: () => void } {
  // Every look at the clock is one second later, so that there is a pause after each graph.
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock += 1_000);
  let goOn!: () => void;
  const held = new Promise<void>(resolve => { goOn = resolve; });
  const paused = new Promise<void>(resolve => { save.between = async () => { resolve(); await held; }; });
  return { paused, goOn };
}

const G = 'urn:g:1';
const S = 'urn:s:1';
const WRITES: Record<string, (store: OxigraphStore) => Promise<unknown>> = {
  insert: store => store.insert([row(G, 'urn:new')]),
  delete: store => store.delete([row(G, S)]),
  deleteByPattern: store => store.deleteByPattern({ graph: G }),
  deleteByPatternWithoutCount: store => store.deleteByPatternWithoutCount({ subject: S }),
  deleteBySubjectPrefix: store => store.deleteBySubjectPrefix(G, 'urn:s'),
  dropGraph: store => store.dropGraph(G),
  replaceGraph: store => store.replaceGraph(G, [row(G, S, '"new"')]),
  replaceAssetGroup: store => store.replaceAssetGroup([{
    graphUri: G, graphQuads: [row(G, S, '"new"')], metaGraphUri: 'urn:g:2', metadataSubject: S, metadataQuads: [row('urn:g:2', S, '"new"')],
  }]),
  replaceGraphAndSubject: store => store.replaceGraphAndSubject(G, [row(G, S, '"new"')], 'urn:g:2', S, [row('urn:g:2', S, '"new"')]),
  replaceSubject: store => store.replaceSubject(G, S, [row(G, S, '"new"')]),
  replaceSubjectAndInsert: store => store.replaceSubjectAndInsert(G, S, [row(G, S, '"new"')], [row(G, 'urn:new')]),
  rfc64AuthorCommitCasV1: store => store.rfc64AuthorCommitCasV1(authorCommitInput()),
  update: store => store.update(`DELETE WHERE { GRAPH <${G}> { ?s ?p ?o } }`),
};

describe('a save of a large embedded store', () => {
  it.each(Object.keys(WRITES))('answers questions between two graphs, and %s waits until the last graph is written', async (method) => {
    const path = newPath();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new OxigraphStore(path, { flushDelayMs: 3_600_000 });
    await store.insert([0, 1, 2, 3].flatMap(g => [row(`urn:g:${g}`, S), row(`urn:g:${g}`, 'urn:s:2')]));
    await seedOldState(store); // What the commit of an author expects to find.
    const before = rowsOf(store);
    const graphs = await store.listGraphs();
    const { paused, goOn } = holdNextSave();
    const saved = store.flush();
    await paused;

    let written = false;
    const write = WRITES[method]!(store).then(() => { written = true; });
    // A second flush, asked after the write, covers it.
    const savedAgain = store.flush();
    expect(await store.query(`ASK { GRAPH <${G}> { <${S}> <urn:p> "old" } }`)).toEqual({ type: 'boolean', value: true });
    expect(await store.countQuads()).toBe(before.length);
    expect(await store.listGraphs()).toEqual(graphs);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(written).toBe(false);
    expect(rowsOf(store)).toEqual(before);

    goOn();
    await saved;
    expect(linesOf(path)).toEqual(before);
    await write;
    await savedAgain;
    expect(rowsOf(store)).not.toEqual(before);
    expect(linesOf(path)).toEqual(rowsOf(store));
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the order of waiting writes, and close() saves them', async () => {
    const path = newPath();
    const store = new OxigraphStore(path, { flushDelayMs: 3_600_000 });
    await store.insert([row('urn:g:0', S), row(G, S)]);
    const { paused, goOn } = holdNextSave();
    const saved = store.flush();
    await paused;
    const writes = [
      store.insert([row(G, 'urn:first')]), store.dropGraph(G), store.insert([row(G, 'urn:last')]),
    ];
    const closed = store.close();
    goOn();
    await Promise.all([saved, closed, ...writes]);
    expect(linesOf(path)).toEqual([`<${S}> <urn:p> "old" <urn:g:0> .`, `<urn:last> <urn:p> "old" <${G}> .`].sort());
  });

  it('lets waiting writes go on when the save fails', async () => {
    const path = newPath();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = new OxigraphStore(path, { flushDelayMs: 3_600_000 });
    await store.insert([row('urn:g:0', S), row(G, S)]);
    let fail!: (error: Error) => void;
    const { paused } = holdNextSave();
    const held = save.between!;
    save.between = () => Promise.race([held(), new Promise<void>((_resolve, reject) => { fail = reject; })]);
    const saved = expect(store.flush()).rejects.toMatchObject({ code: 'EIO' });
    await paused;
    const write = store.insert([row(G, 'urn:new')]);
    fail(Object.assign(new Error('the disk is gone'), { code: 'EIO' }));
    await saved;
    await write;
    save.between = undefined;
    await store.close();
    expect(linesOf(path)).toHaveLength(3);
  });

  it('starts at more than 750,000 rows, and saves all of them', async () => {
    const path = newPath();
    const rows = 750_000;
    writeFileSync(path, Array.from({ length: rows }, (_, i) => `<urn:s:${i}> <urn:p> "${i}" <urn:g:${i % 5}> .\n`).join(''));
    const store = new OxigraphStore(path, { flushDelayMs: 3_600_000 });
    const dump = vi.spyOn(oxigraph.Store.prototype, 'dump');
    const match = vi.spyOn(oxigraph.Store.prototype, 'match');
    await store.insert([row(G, 'urn:one-more')]);
    await store.flush();
    expect(match).not.toHaveBeenCalled();
    expect(dump).toHaveBeenCalledTimes(6); // Five graphs and the default graph.
    const lines = readFileSync(path, 'utf8').split('\n').slice(0, -1);
    expect(lines).toHaveLength(rows + 1);
    expect(new Set(lines).size).toBe(rows + 1);
    expect(lines).toContain('<urn:s:749999> <urn:p> "749999" <urn:g:4> .');
    expect(lines).toContain('<urn:one-more> <urn:p> "old" <urn:g:1> .');
  }, 120_000);
});
