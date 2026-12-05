import { describe, expect, it } from 'vitest';
import type { TripleStore } from '../../src/triple-store.js';
import type { ReadGraphWriteOptions, ReadGraphWritePlan } from '../../src/read-graph/adapter-contract.js';
import type { WriteRequestCase } from './common-write-cases.js';

export const PLAN: ReadGraphWritePlan = {
  readGraphs: ['urn:test:rg:read'],
  before: [
    'DELETE DATA { GRAPH <urn:test:rg:read> { <urn:test:rg:s> <urn:test:rg:p> "before-1" } }',
    'DELETE DATA { GRAPH <urn:test:rg:read> { <urn:test:rg:s> <urn:test:rg:p> "before-2" } }',
  ],
  after: ['INSERT DATA { GRAPH <urn:test:rg:read> { <urn:test:rg:s> <urn:test:rg:p> "after-1" } }'],
};
export const planned = (plan: ReadGraphWritePlan): ReadGraphWriteOptions => ({ readGraphPlan: plan });
export type WriteRecorder<Store> = (run: (store: Store) => Promise<unknown>) => Promise<{ requests: string[]; error?: unknown }>;

/** HTTP requests and embedded calls keep their recorded request kind before the newline. */
export function carrying(request: string, plan: ReadGraphWritePlan = PLAN): string {
  const [type, ...body] = request.split('\n');
  return `${type}\n${[...plan.before, body.join('\n'), ...plan.after].join('\n;\n')}`;
}

/** Adapter-owned recorders, fixtures and plan encoding; one shared set of contract assertions. */
export function registerWriteRequestContract<Store extends Pick<TripleStore, 'insert'>>(options: {
  name: string;
  cases: readonly WriteRequestCase<Store>[];
  plannedCases: readonly WriteRequestCase<Store>[];
  fixture: Readonly<Record<string, readonly string[]>>;
  record: WriteRecorder<Store>;
  expectedPlan: (write: WriteRequestCase<Store>, baseline: readonly string[], plan: ReadGraphWritePlan) => readonly string[];
  insertError: RegExp;
}): void {
  const { cases, plannedCases, fixture, record, expectedPlan } = options;
  describe(options.name, () => {
    it('records every write case once', () => {
      expect(Object.keys(fixture).sort()).toEqual(cases.map(c => c.name).sort());
    });
    it.each(cases)('$name sends the recorded requests', async write => {
      const { requests, error } = await record(store => write.run(store));
      expect(error).toBeUndefined();
      expect(requests).toEqual(fixture[write.name]);
    });
    it.each(cases)('$name sends the recorded requests for a plan without operations', async write => {
      const { requests, error } = await record(store => write.run(store, planned({ readGraphs: [], before: [], after: [] })));
      expect(error).toBeUndefined();
      expect(requests).toEqual(fixture[write.name]);
    });
    it.each(plannedCases)('$name carries the plan with its data write and preserves other requests', async write => {
      const { requests, error } = await record(store => write.run(store, planned(PLAN)));
      expect(error).toBeUndefined();
      expect(requests).toEqual(expectedPlan(write, fixture[write.name]!, PLAN));
    });
    it('carries only the supplied side of a plan', async () => {
      const write = cases.find(c => c.name === 'replaceSubject')!;
      for (const plan of [{ ...PLAN, after: [] }, { ...PLAN, before: [] }]) {
        const { requests, error } = await record(store => write.run(store, planned(plan)));
        expect(error).toBeUndefined();
        expect(requests).toEqual(expectedPlan(write, fixture[write.name]!, plan));
      }
    });
    it('insert refuses operations before sending anything', async () => {
      const insert = cases.find(c => c.name === 'insert')!;
      const { requests, error } = await record(store => insert.run(store, planned(PLAN)));
      expect(String(error)).toMatch(options.insertError);
      expect(requests).toEqual([]);
    });
  });
}

/** Shared caller-update text composition checks for the HTTP request recorders. */
export function registerHttpUpdateTextContract<Store extends Required<Pick<TripleStore, 'update'>>>(
  name: string, record: WriteRecorder<Store>,
): void {
  describe(name, () => {
    it.each([
      ['a final separator', 'DROP SILENT GRAPH <urn:test:g> ;  \n', 'DROP SILENT GRAPH <urn:test:g>   \n'],
      ['a final separator before a comment', 'DROP SILENT GRAPH <urn:test:g>; # done', 'DROP SILENT GRAPH <urn:test:g> # done'],
      ['a separator only inside a string', 'INSERT DATA { <urn:test:s> <urn:test:p> "a ;" }', 'INSERT DATA { <urn:test:s> <urn:test:p> "a ;" }'],
      ['a separator only inside an IRI', 'DROP SILENT GRAPH <urn:test:g;>', 'DROP SILENT GRAPH <urn:test:g;>'],
      ['a separator only inside a comment', 'DROP SILENT GRAPH <urn:test:g> # done;', 'DROP SILENT GRAPH <urn:test:g> # done;'],
    ])('a caller update with %s stays one valid request', async (_case, sparql, own) => {
      const { requests } = await record((store) => store.update(sparql, planned(PLAN)));
      expect(requests).toEqual([carrying(`application/sparql-update\n${own}`)]);
      // Without operations the caller's text goes out exactly as it is.
      expect((await record((store) => store.update(sparql))).requests)
        .toEqual([`application/sparql-update\n${sparql}`]);
    });

    it.each([
      ['an escaped semicolon ending a prefixed name', ' DROP SILENT GRAPH ex:member\\;', ' DROP SILENT GRAPH ex:member\\;'],
      ['a final separator after an escaped semicolon', ' DROP SILENT GRAPH ex:member\\; ;', ' DROP SILENT GRAPH ex:member\\; '],
    ])('a caller update with %s keeps its prologue first and stays one valid request', async (_case, operations, own) => {
      const prologue = 'PREFIX ex: <urn:test:>';
      const { requests } = await record((store) => store.update(`${prologue}${operations}`, planned(PLAN)));
      expect(requests).toEqual([`application/sparql-update\n${prologue}\n${[...PLAN.before, own, ...PLAN.after].join('\n;\n')}`]);
    });

    it.each([
      ['one declaration', 'PREFIX ex: <urn:test:ex:>', ' INSERT DATA { ex:s ex:p "o" }'],
      ['declarations, comments and a base',
        '# replace\nprefix ex:<urn:test:ex:#> # two\nBASE <urn:test:base/>\nPREFIX : <urn:test:default:>', '\nINSERT DATA { :s ex:p <o> }'],
      ['a comment inside a declaration', 'PREFIX ex: # namespace\n<urn:test:ex:>', ' INSERT DATA { ex:s ex:p "o" }'],
      ['long whitespace after it', 'PREFIX ex: <urn:test:ex:>', `${' '.repeat(100_000)}INSERT DATA { ex:s ex:p "o" }`],
    ])('a caller update that opens with a prologue keeps it at the start: %s', async (_case, prologue, operations) => {
      const { requests } = await record((store) => store.update(`${prologue}${operations}`, planned(PLAN)));
      expect(requests).toEqual([`application/sparql-update\n${prologue}\n${carrying(`x\n${operations}`).slice(2)}`]);
    });

    it.each([
      ['a prologue later in the caller text', 'DROP SILENT GRAPH <urn:test:g> ; PREFIX ex: <urn:test:ex:> INSERT DATA { ex:s ex:p "o" }'],
      ['long whitespace before an update with no prologue', `${' '.repeat(100_000)}DROP SILENT GRAPH <urn:test:g>`],
    ])('%s stays where it is', async (_case, sparql) => {
      const startedAt = performance.now();
      const { requests } = await record((store) => store.update(sparql, planned(PLAN)));
      expect(requests).toEqual([carrying(`application/sparql-update\n${sparql}`)]);
      // One linear scan of the text: no backtracking over whitespace.
      expect(performance.now() - startedAt).toBeLessThan(2_000);
    });

  });
}
