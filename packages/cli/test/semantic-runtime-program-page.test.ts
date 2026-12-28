import { describe, expect, it } from 'vitest';
import { programPage } from '../src/semantic-runtime-program-page.js';

const operations = Array.from({ length: 131_072 }, (_, i) => 'urn:operation:' + String(i).padStart(6, '0'));
const inspect = (operationIri: string) => ({ operationIri, binding: { enabled: true, program: { programIri: operationIri.replace('operation', 'program') } } });
describe('Program approval pages', () => {
  it('traverses 131072 approvals without duplicates or a catalog cap', () => {
    let cursor: string | undefined;
    const found: string[] = [];
    do {
      const page = programPage('graph', operations, inspect, { limit: 256, cursor });
      found.push(...page.items.map(item => item.operationIri));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(found).toEqual(operations);
  });
  it('defaults to 50 and rejects invalid page sizes', () => {
    expect(programPage('graph', operations, inspect).items).toHaveLength(50);
    for (const limit of [0, -1, 257, 1.5, NaN, Infinity])
      expect(() => programPage('graph', operations, inspect, { limit })).toThrow('INVALID_PROGRAM_PAGE');
  });
  it('seeks directly past the cursor and materializes only one page plus its lookahead', () => {
    const first = programPage('graph', operations, inspect, { limit: 256 });
    let reads = 0;
    programPage('graph', operations, op => { reads++; return inspect(op); }, { limit: 50, cursor: first.nextCursor! });
    expect(reads).toBe(51);
  });
  it('binds cursors to graph, principal and filters; malformed cursors fail explicitly', () => {
    const input = { caller: 'owner', search: 'urn:', excludeProgramPrefixes: ['urn:internal:'] };
    const cursor = programPage('graph', operations, inspect, input).nextCursor!;
    for (const [graph, options] of [
      ['other', input], ['graph', { ...input, caller: 'other' }],
      ['graph', { ...input, search: '' }], ['graph', { ...input, excludeProgramPrefixes: [] }],
    ] as const) expect(() => programPage(graph, operations, inspect, { ...options, cursor })).toThrow('INVALID_PROGRAM_PAGE_CURSOR');
    expect(() => programPage('graph', operations, inspect, { cursor: 'not-json' })).toThrow('INVALID_PROGRAM_PAGE_CURSOR');
  });
  it('filters revoked and internal approvals before filling pages, and searches operation and Program IRIs', () => {
    const read = (op: string) => ({ operationIri: op, binding: { enabled: op !== 'b', program: { programIri: op === 'a' ? 'urn:internal:a' : 'urn:program:' + op } } });
    const page = programPage('graph', ['a', 'b', 'c', 'd'], read, { limit: 1, excludeProgramPrefixes: ['urn:internal:'] });
    expect(page.items.map(x => x.operationIri)).toEqual(['c']);
    expect(programPage('graph', ['a', 'b', 'c', 'd'], read, { search: 'PROGRAM:D' }).items.map(x => x.operationIri)).toEqual(['d']);
    expect(programPage('graph', ['a', 'b', 'c', 'd'], read, { limit: 1, excludeProgramPrefixes: ['urn:internal:'], cursor: page.nextCursor! }).nextCursor).toBeNull();
  });
  it('keeps cursor size independent of filter length while binding the canonical filter scope', () => {
    const prefixes = Array.from({ length: 4 }, (_, i) => `urn:excluded:${i}:` + 'x'.repeat(2000));
    const options = { limit: 1, search: 'urn:', excludeProgramPrefixes: prefixes };
    const cursor = programPage('graph', operations, inspect, options).nextCursor!;
    const short = programPage('graph', operations, inspect, { limit: 1 }).nextCursor!;
    expect(cursor.length).toBe(short.length);
    const next = programPage('graph', operations, inspect, {
      ...options, cursor, excludeProgramPrefixes: [...prefixes].reverse().concat(prefixes[0]!),
    });
    expect(next.items.map(item => item.operationIri)).toEqual([operations[1]]);
    expect(() => programPage('graph', operations, inspect, {
      ...options, cursor, excludeProgramPrefixes: [...prefixes, 'urn:another:'],
    })).toThrow('INVALID_PROGRAM_PAGE_CURSOR');
  });
});
