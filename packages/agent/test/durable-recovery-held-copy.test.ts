import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOperationContext, syncProgressUsage } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad, type QueryOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import { RecoveryMaterializationOwner, type RecoveryMaterializationPorts } from '../src/durable-recovery-materialization.js';
import type { DurableRecoveryAuthority } from '../src/durable-recovery-authority.js';
import { verifyExactGraphContent } from '../src/exact-graph-content-verifier.js';
import * as materialization from '../src/sync/requester/graph-scoped-materialization.js';
import { materializeVerifiedGraphScopedAsset, type VerifiedGraphScopedAsset } from '../src/sync/requester/graph-scoped-materialization.js';
import type { HeldCopyPolicy } from '../src/sync/requester/graph-scoped-publication.js';
import { materializedAssetConsumer } from '../src/sync/requester/durable-asset-consumer.js';
import { createDurableSyncAccumulator } from '../src/sync/durable-progress.js';
import { DurableRecoveryProgress } from '../src/sync/durable-recovery-progress.js';
import { syncScopeOwner } from './_helpers/sync-scope.js';

afterEach(() => vi.restoreAllMocks());

const DKG = 'http://dkg.io/ontology/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const XSD_DATE_TIME = `${XSD}dateTime`;
const contextGraphId = 'held-copy-recovery';
const metaGraph = `did:dkg:context-graph:${contextGraphId}/_meta`;
const assertionGraph = `did:dkg:context-graph:${contextGraphId}/_verifiable_memory/0x1111111111111111111111111111111111111111/1`;
const ual = 'did:dkg:otp:2043/0x1111111111111111111111111111111111111111/1';
const root = 'ab'.repeat(32);

function dataQuads(version: number, rows = 3): Quad[] {
  return Array.from({ length: rows }, (_, index) => ({
    subject: `http://example.com/entity/${index}`,
    predicate: 'http://example.com/value',
    object: `"v${version}-${index}"`,
    graph: assertionGraph,
  }));
}

function asset(version = 1, receivedAt = '2026-11-19T08:00:00.000Z'): VerifiedGraphScopedAsset {
  return {
    merkleRootHex: root,
    contextGraphId,
    ual,
    assertionVersion: BigInt(version),
    assertionGraph,
    metaGraph,
    dataQuads: dataQuads(version),
    metadataQuads: [
      ['assertionVersion', `"${version}"`],
      ['assertionGraph', assertionGraph],
      ['merkleRoot', `"${root}"`],
      ['status', '"confirmed"'],
      ['publishedAt', `"${receivedAt}"^^<${XSD_DATE_TIME}>`],
    ].map(([predicate, object]) => ({ subject: ual, predicate: `${DKG}${predicate}`, object, graph: metaGraph })),
  };
}

async function rows(store: TripleStore, graph: string, subject?: string): Promise<string[]> {
  const result = await store.query(subject
    ? `SELECT ?p ?o WHERE { GRAPH <${graph}> { <${subject}> ?p ?o } }`
    : `SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
  if (result.type !== 'bindings') return [];
  return result.bindings.map(row => [row.s, row.p, row.o].filter(Boolean).join(' ')).sort();
}

/** A held copy as the first recovery leaves it, and a count of the replacements written after it. */
async function heldCopy(store = new OxigraphStore()) {
  await expect(materializeVerifiedGraphScopedAsset({ store, asset: asset() })).resolves.toBe('applied');
  const writes = vi.spyOn(store, 'replaceGraphAndSubject');
  return { store, writes };
}

/** Compares the content and reports what a write added, or only looks whether the copy is exact. */
const policy = (counts: boolean, onContentAdded: () => void): HeldCopyPolicy => (
  counts ? { compare: 'content', onContentAdded } : { compare: 'exact' });

describe('recovering a graph-scoped copy this node already holds', () => {
  it.each([true, false])('does not write a same-version replay the store already holds exactly: counted %s', async (counts) => {
    const { store, writes } = await heldCopy();
    const onContentAdded = vi.fn();
    const before = { data: await rows(store, assertionGraph), meta: await rows(store, metaGraph, ual) };

    await expect(materializeVerifiedGraphScopedAsset({ store, asset: asset(), heldCopy: policy(counts, onContentAdded) }))
      .resolves.toBe('unchanged');

    expect(writes).not.toHaveBeenCalled();
    expect({ data: await rows(store, assertionGraph), meta: await rows(store, metaGraph, ual) }).toEqual(before);
    expect(onContentAdded).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps the first receive time when only this replay was received later: counted %s', async (counts) => {
    const { store, writes } = await heldCopy();
    const onContentAdded = vi.fn();

    await expect(materializeVerifiedGraphScopedAsset({
      store, asset: asset(1, '2026-11-19T09:30:00.000Z'), heldCopy: policy(counts, onContentAdded),
    })).resolves.toBe('unchanged');

    expect(writes).not.toHaveBeenCalled();
    expect(await rows(store, metaGraph, ual)).toContain(`${DKG}publishedAt "2026-11-19T08:00:00Z"^^<${XSD_DATE_TIME}>`);
    expect(onContentAdded).not.toHaveBeenCalled();
  });

  /** The asset with one more value, and with its number of public triples in a form of the peer's. */
  const withValue = (object: string): VerifiedGraphScopedAsset => {
    const base = asset();
    return {
      ...base,
      dataQuads: [...base.dataQuads, { ...base.dataQuads[0]!, predicate: 'http://example.com/typed', object }],
      metadataQuads: [...base.metadataQuads,
        { subject: ual, predicate: `${DKG}publicTripleCount`, object: `"04"^^<${XSD}nonNegativeInteger>`, graph: metaGraph }],
    };
  };

  it.each([
    `"2026-11-19T08:00:00.000Z"^^<${XSD_DATE_TIME}>`, `"1.50"^^<${XSD}decimal>`, `"007"^^<${XSD}integer>`,
    `"1.0E0"^^<${XSD}double>`, '"tab\there"',
  ])('writes a copy again whose value this store writes differently, and adds no content: %s', async (value) => {
    const store = new OxigraphStore();
    await expect(materializeVerifiedGraphScopedAsset({ store, asset: withValue(value) })).resolves.toBe('applied');
    const held = await rows(store, assertionGraph);
    expect(held).not.toContain(`http://example.com/entity/0 http://example.com/typed ${value}`);
    const writes = vi.spyOn(store, 'replaceGraphAndSubject');
    const onContentAdded = vi.fn();

    await expect(materializeVerifiedGraphScopedAsset({ store, asset: withValue(value), heldCopy: { compare: 'content', onContentAdded } }))
      .resolves.toBe('applied');

    // Only the store knows that this write leaves the same copy.
    expect(writes).toHaveBeenCalledOnce();
    expect(onContentAdded).not.toHaveBeenCalled();
    expect(await rows(store, assertionGraph)).toEqual(held);
  });

  it('tells another form of a value, as the store returns it, from another value', async () => {
    const { store, writes } = await heldCopy();
    const time = (seconds: string) => `"2026-11-19T08:00:${seconds}Z"^^<${XSD_DATE_TIME}>`;
    await store.insert([{ ...dataQuads(1)[0]!, predicate: 'http://example.com/typed', object: time('00') }]);
    const query = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation(async (sparql: string, options?: QueryOptions) => {
      const result = await query(sparql, options);
      if (result.type !== 'bindings' || !options?.source?.endsWith('.heldCopy')) return result;
      return { ...result, bindings: result.bindings.map(row => ({ ...row, o: row.o === time('00') ? time('00.000') : row.o! })) };
    });
    const onContentAdded = vi.fn();
    const replay = (object: string) => materializeVerifiedGraphScopedAsset({
      store, asset: { ...asset(), dataQuads: withValue(object).dataQuads }, heldCopy: { compare: 'content', onContentAdded },
    });

    // The term it returns is what the peer sent, or another form of it, or another value.
    await expect(replay(time('00.000'))).resolves.toBe('unchanged');
    expect(writes).not.toHaveBeenCalled();
    await expect(replay(time('00'))).resolves.toBe('applied');
    expect(writes).toHaveBeenCalledOnce();
    expect(onContentAdded).not.toHaveBeenCalled();
    await expect(replay(time('01'))).resolves.toBe('applied');
    expect(writes).toHaveBeenCalledTimes(2);
    expect(onContentAdded).toHaveBeenCalledOnce();
  });

  /** One moment in two forms, which Oxigraph keeps as two rows and the Merkle leaf as one. */
  const moment = (hour: string, zone: '' | 'Z') => `"2026-11-19T${hour}:00:00${zone}"^^<${XSD_DATE_TIME}>`;
  const valueQuads = (objects: string[]): Quad[] => objects.map(object => (
    { ...dataQuads(1)[0]!, predicate: 'http://example.com/typed', object }));
  const withValues = (objects: string[]): VerifiedGraphScopedAsset => (
    { ...asset(), dataQuads: [...asset().dataQuads, ...valueQuads(objects)] });
  /** What the check of held content says about the stored copy of the asset. */
  const checked = async (store: TripleStore, { dataQuads: quads }: VerifiedGraphScopedAsset) => (await verifyExactGraphContent(store, {
    graphUri: assertionGraph, publicTripleCount: quads.length, expectedMerkleRoot: computeFlatKCRootV10(quads, []), source: 'test',
  })).status;

  /** The reads of the stored copy's data: the most rows that each asks for. */
  const heldCopyReads = (query: { mock: { calls: Parameters<TripleStore['query']>[] } }): number[] => query.mock.calls
    .filter(([, options]) => options?.source?.endsWith('.heldCopy')).map(([sparql]) => Number(/ LIMIT (\d+)$/.exec(sparql)?.[1]));
  const counted = <T extends object>(cases: T[]) => cases.flatMap((entry) => [true, false].map((counts) => ({ ...entry, counts })));

  // A copy that has every value and no other adds no content when it is written again: before the write
  // it looks the same as in a store that keeps two rows with one value as one.
  it.each(counted([
    { name: 'has a time without its zone', expected: [moment('08', 'Z')], stored: [moment('08', '')], before: 'verified', adds: false },
    { name: 'lacks one of two rows that are one value', expected: [moment('08', ''), moment('08', 'Z')],
      stored: [moment('08', 'Z')], before: 'count-mismatch', adds: false },
    { name: 'has another form of one value in place of a row it lacks', expected: [moment('08', ''), moment('09', '')],
      stored: [moment('08', ''), moment('08', 'Z')], before: 'merkle-mismatch', adds: true },
    { name: 'has the second form of the wrong value', expected: [moment('08', ''), moment('08', 'Z'), moment('09', '')],
      stored: [moment('08', ''), moment('09', ''), moment('09', 'Z')], before: 'verified', adds: false },
  ]))('repairs a held copy that $name: counted $counts', async ({ expected, stored, before, adds, counts }) => {
    const store = new OxigraphStore();
    const recovered = withValues(expected);
    await expect(materializeVerifiedGraphScopedAsset({ store, asset: recovered })).resolves.toBe('applied');
    const complete = await rows(store, assertionGraph);
    await store.delete(valueQuads(expected));
    await store.insert(valueQuads(stored));
    expect(await rows(store, assertionGraph)).toHaveLength(3 + stored.length);
    expect(await checked(store, recovered)).toBe(before);
    const writes = vi.spyOn(store, 'replaceGraphAndSubject');
    const query = vi.spyOn(store, 'query');
    const onContentAdded = vi.fn();

    await expect(materializeVerifiedGraphScopedAsset({ store, asset: recovered, heldCopy: policy(counts, onContentAdded) }))
      .resolves.toBe('applied');

    expect(writes).toHaveBeenCalledOnce();
    expect(onContentAdded).toHaveBeenCalledTimes(counts && adds ? 1 : 0);
    expect(heldCopyReads(query)).toHaveLength(1);
    expect(await rows(store, assertionGraph)).toEqual(complete);
    expect(await checked(store, recovered)).toBe('verified');
    await expect(materializeVerifiedGraphScopedAsset({ store, asset: recovered, heldCopy: policy(counts, onContentAdded) })).resolves.toBe('unchanged');
    expect(writes).toHaveBeenCalledOnce();
    expect(onContentAdded).toHaveBeenCalledTimes(counts && adds ? 1 : 0);
  });

  it.each(counted([
    { holds: 'a second form of a value', values: ['08'], extra: [moment('08', '')], adds: 0 },
    { holds: 'another value', values: ['08'], extra: ['"further"'], adds: 1 },
    { holds: 'a second form of a value, and another value', values: ['08'], extra: [moment('08', ''), '"further"'], adds: 1 },
    { holds: 'both forms of a value it should not hold', values: ['08'], extra: [moment('09', ''), moment('09', 'Z')], adds: 1 },
    { holds: 'second forms of two values', values: ['08', '09'], extra: [moment('08', ''), moment('09', '')], adds: 0 },
    { holds: 'second forms of two values, and another value', values: ['08', '09'],
      extra: [moment('08', ''), moment('09', ''), '"further"'], adds: 1 },
  ]))('replaces a held copy that also holds $holds, which repairs content $adds times: counted $counts', async ({ values, extra, adds, counts }) => {
    const store = new OxigraphStore();
    const recovered = withValues(values.map((hour) => moment(hour, 'Z')));
    await materializeVerifiedGraphScopedAsset({ store, asset: recovered });
    const complete = await rows(store, assertionGraph);
    await store.insert(valueQuads(extra));
    expect(await rows(store, assertionGraph)).toHaveLength(complete.length + extra.length);
    const query = vi.spyOn(store, 'query');
    const writes = vi.spyOn(store, 'replaceGraphAndSubject');
    const onContentAdded = vi.fn();
    const replay = () => materializeVerifiedGraphScopedAsset({ store, asset: recovered, heldCopy: policy(counts, onContentAdded) });

    await expect(replay()).resolves.toBe('applied');

    // One read, with room for a second form of every value only when somebody wants to know what the write adds.
    expect(heldCopyReads(query)).toEqual([(counts ? 2 * complete.length : complete.length) + 1]);
    expect(onContentAdded).toHaveBeenCalledTimes(counts ? adds : 0);
    expect(await rows(store, assertionGraph)).toEqual(complete);
    await expect(replay()).resolves.toBe('unchanged');
    expect(writes).toHaveBeenCalledOnce();
    expect(onContentAdded).toHaveBeenCalledTimes(counts ? adds : 0);
  });

  /** A store that keeps every form of a literal, and answers with the rows of the asset's graph in the order in which they are here. */
  const formKeepingStore = (held: Quad[]) => {
    const store = new OxigraphStore();
    const graph = { rows: held };
    const query = store.query.bind(store), replace = store.replaceGraphAndSubject.bind(store);
    const answered: number[] = [];
    vi.spyOn(store, 'query').mockImplementation(async (sparql: string, options?: QueryOptions) => {
      if (!options?.source?.endsWith('.heldCopy')) return query(sparql, options);
      const bindings = graph.rows.slice(0, Number(/ LIMIT (\d+)$/.exec(sparql)![1]))
        .map(({ subject, predicate, object }) => ({ s: subject, p: predicate, o: object }));
      answered.push(bindings.length);
      return { type: 'bindings', bindings };
    });
    const writes = vi.spyOn(store, 'replaceGraphAndSubject').mockImplementation(async (...args) => {
      await replace(...args);
      graph.rows = args[1];
    });
    return { store, graph, answered, writes };
  };

  /** Fifty forms of one moment. */
  const forms = Array.from({ length: 50 }, (_, digits) => `"2026-11-19T08:00:00.0${'0'.repeat(digits)}Z"^^<${XSD_DATE_TIME}>`);
  it.each(counted([
    { copy: 'every value in more forms than there is room for', held: [...valueQuads(forms), ...dataQuads(1)], adds: 0 },
    // The read says nothing of a row that it does not reach, so this repair is not counted.
    { copy: 'another value behind more forms than there is room for', held: [...valueQuads([...forms, '"further"']), ...dataQuads(1)], adds: 0 },
    { copy: 'another value among many forms', held: [...valueQuads(['"further"', ...forms]), ...dataQuads(1)], adds: 1 },
    { copy: 'many other values', held: valueQuads(Array.from({ length: 50 }, (_, index) => `"other-${index}"`)), adds: 1 },
  ]))('replaces a held copy with $copy after one read in proportion to the replacement: counted $counts', async ({ held, adds, counts }) => {
    const recovered = withValues([moment('08', 'Z')]);
    const { store, graph, answered, writes } = formKeepingStore([]);
    await materializeVerifiedGraphScopedAsset({ store, asset: recovered });
    graph.rows = held;
    writes.mockClear();
    const onContentAdded = vi.fn();
    const replay = () => materializeVerifiedGraphScopedAsset({ store, asset: recovered, heldCopy: policy(counts, onContentAdded) });

    await expect(replay()).resolves.toBe('applied');

    // Four rows are expected, and more than fifty are held.
    expect(answered).toEqual([counts ? 9 : 5]);
    expect(onContentAdded).toHaveBeenCalledTimes(counts ? adds : 0);
    expect(graph.rows).toEqual(recovered.dataQuads);
    await expect(replay()).resolves.toBe('unchanged');
    expect(writes).toHaveBeenCalledOnce();
    expect(onContentAdded).toHaveBeenCalledTimes(counts ? adds : 0);
  });

  it('tells a copy with every value in two forms, which just fits in the read, from one that lacks a value', async () => {
    const twoForms = (hours: string[]) => valueQuads(hours.flatMap((hour) => [moment(hour, ''), moment(hour, 'Z')]));
    const recovered = { ...asset(), dataQuads: valueQuads([moment('08', 'Z'), moment('09', 'Z')]) };
    for (const { held, adds } of [{ held: twoForms(['08', '09']), adds: 0 }, { held: twoForms(['08']), adds: 1 }]) {
      const { store, graph } = formKeepingStore([]);
      await materializeVerifiedGraphScopedAsset({ store, asset: recovered });
      graph.rows = held;
      const onContentAdded = vi.fn();
      await expect(materializeVerifiedGraphScopedAsset({ store, asset: recovered, heldCopy: { compare: 'content', onContentAdded } })).resolves.toBe('applied');
      expect(onContentAdded).toHaveBeenCalledTimes(adds);
    }
  });

  it('writes a copy again when this store keeps two of its rows as one, because the check of held content refuses it', async () => {
    const store = new OxigraphStore();
    const onContentAdded = vi.fn();
    const recovered = withValues([`"01"^^<${XSD}integer>`, `"1"^^<${XSD}integer>`]);
    await materializeVerifiedGraphScopedAsset({ store, asset: recovered, heldCopy: { compare: 'content', onContentAdded } });
    expect(onContentAdded).toHaveBeenCalledOnce();
    expect(await rows(store, assertionGraph)).toHaveLength(4);
    expect(await checked(store, recovered)).toBe('count-mismatch');

    const writes = vi.spyOn(store, 'replaceGraphAndSubject');
    await expect(materializeVerifiedGraphScopedAsset({ store, asset: recovered, heldCopy: { compare: 'content', onContentAdded } })).resolves.toBe('applied');
    expect(writes).toHaveBeenCalledOnce();
    // It left the same copy.
    expect(await checked(store, recovered)).toBe('count-mismatch');
    expect(onContentAdded).toHaveBeenCalledOnce();
  });

  it.each([true, false])('does not write a held copy again because a row was sent twice: counted %s', async (counts) => {
    const { store, writes } = await heldCopy();
    const onContentAdded = vi.fn();
    const twice = { ...asset(), dataQuads: [...asset().dataQuads, asset().dataQuads[0]!] };

    await expect(materializeVerifiedGraphScopedAsset({ store, asset: twice, heldCopy: policy(counts, onContentAdded) })).resolves.toBe('unchanged');

    expect(writes).not.toHaveBeenCalled();
    expect(onContentAdded).not.toHaveBeenCalled();
  });

  it.each([true, false])('replaces a held copy that has an extra row: counted %s', async (counts) => {
    const { store, writes } = await heldCopy();
    const onContentAdded = vi.fn();
    await store.insert([{ subject: 'http://example.com/injected', predicate: 'http://example.com/value',
      object: '"extra"', graph: assertionGraph }]);

    await expect(materializeVerifiedGraphScopedAsset({ store, asset: asset(), heldCopy: policy(counts, onContentAdded) }))
      .resolves.toBe('applied');

    expect(writes).toHaveBeenCalledOnce();
    expect(await rows(store, assertionGraph)).not.toContain('http://example.com/injected http://example.com/value "extra"');
    expect(await rows(store, assertionGraph)).toHaveLength(3);
    expect(onContentAdded).toHaveBeenCalledTimes(counts ? 1 : 0);
  });

  it.each([true, false])('replaces a held copy that lacks a row: counted %s', async (counts) => {
    const { store, writes } = await heldCopy();
    const onContentAdded = vi.fn();
    await store.delete([dataQuads(1)[0]!]);

    await expect(materializeVerifiedGraphScopedAsset({ store, asset: asset(), heldCopy: policy(counts, onContentAdded) }))
      .resolves.toBe('applied');

    expect(writes).toHaveBeenCalledOnce();
    expect(await rows(store, assertionGraph)).toHaveLength(3);
    expect(onContentAdded).toHaveBeenCalledTimes(counts ? 1 : 0);
  });

  it.each(counted([
    { name: 'has a value that the replacement lacks', predicate: 'publicTripleCount', object: '"99"', otherValue: true },
    { name: 'has its receive time in two forms', predicate: 'publishedAt', object: moment('08', ''), otherValue: false },
  ]))('replaces a held copy whose metadata $name: counted $counts', async ({ predicate, object, otherValue, counts }) => {
    const { store, writes } = await heldCopy();
    const before = await rows(store, metaGraph, ual);
    await store.insert([{ subject: ual, predicate: `${DKG}${predicate}`, object, graph: metaGraph }]);
    expect(await rows(store, metaGraph, ual)).toHaveLength(before.length + 1);
    const onContentAdded = vi.fn();
    const query = vi.spyOn(store, 'query');

    await expect(materializeVerifiedGraphScopedAsset({ store, asset: asset(), heldCopy: policy(counts, onContentAdded) }))
      .resolves.toBe('applied');

    expect(writes).toHaveBeenCalledOnce();
    expect(onContentAdded).toHaveBeenCalledTimes(counts && otherValue ? 1 : 0);
    // Its data is read only when the metadata leave open what somebody wants to know.
    expect(heldCopyReads(query)).toHaveLength(counts && !otherValue ? 1 : 0);
    expect(await rows(store, metaGraph, ual)).toEqual(before);
  });

  it('still writes and quarantines a held copy whose binding changed during the replay', async () => {
    const { store, writes } = await heldCopy();
    const onContentAdded = vi.fn();

    await expect(materializeVerifiedGraphScopedAsset({
      store, asset: asset(), heldCopy: { compare: 'content', onContentAdded }, shouldQuarantineCommitted: () => true,
    })).resolves.toBe('quarantined');

    expect(writes).toHaveBeenCalledTimes(2);
    expect(onContentAdded).not.toHaveBeenCalled();
    expect(await rows(store, assertionGraph)).toEqual([]);
    expect(await rows(store, metaGraph, ual)).toEqual([]);
  });

  it.each([
    { copy: 'a fresh asset', quarantine: true }, { copy: 'a fresh asset', quarantine: false },
    { copy: 'a damaged copy', quarantine: true }, { copy: 'a damaged copy', quarantine: false },
  ])('reports the content that $copy adds only when it stays: quarantined $quarantine', async ({ copy, quarantine }) => {
    const store = new OxigraphStore();
    if (copy === 'a damaged copy') {
      await heldCopy(store);
      await store.delete([dataQuads(1)[0]!]);
    }
    const writes = vi.spyOn(store, 'replaceGraphAndSubject').mockClear();
    const onContentAdded = vi.fn();

    await expect(materializeVerifiedGraphScopedAsset({
      store, asset: asset(), heldCopy: { compare: 'content', onContentAdded }, shouldQuarantineCommitted: () => quarantine,
    })).resolves.toBe(quarantine ? 'quarantined' : 'applied');

    expect(onContentAdded).toHaveBeenCalledTimes(quarantine ? 0 : 1);
    expect(writes).toHaveBeenCalledTimes(quarantine ? 2 : 1);
    expect(await rows(store, assertionGraph)).toHaveLength(quarantine ? 0 : 3);
    expect(await rows(store, metaGraph, ual)).toHaveLength(quarantine ? 0 : 5);
  });

  it('reports no added content for a write whose recovery is no longer current once it is committed', async () => {
    const store = new OxigraphStore();
    const replace = store.replaceGraphAndSubject.bind(store);
    let current = true;
    vi.spyOn(store, 'replaceGraphAndSubject').mockImplementation(async (...args) => {
      await replace(...args);
      current = false;
    });
    const onContentAdded = vi.fn();

    await expect(materializeVerifiedGraphScopedAsset({
      store, asset: asset(), heldCopy: { compare: 'content', onContentAdded }, isCurrent: () => current,
    })).resolves.toBe('quarantined');

    expect(onContentAdded).not.toHaveBeenCalled();
  });

  it('writes a same-version replay as before when the caller does not keep held copies', async () => {
    const { store, writes } = await heldCopy();

    await expect(materializeVerifiedGraphScopedAsset({ store, asset: asset() })).resolves.toBe('applied');

    expect(writes).toHaveBeenCalledOnce();
  });

  it('still refuses a replay older than the stored version', async () => {
    const store = new OxigraphStore();
    await expect(materializeVerifiedGraphScopedAsset({ store, asset: asset(2) })).resolves.toBe('applied');

    await expect(materializeVerifiedGraphScopedAsset({ store, asset: asset(1), heldCopy: { compare: 'exact' } }))
      .resolves.toBe('stale');
  });

  it('writes a newer version over a held older one', async () => {
    const { store, writes } = await heldCopy();

    await expect(materializeVerifiedGraphScopedAsset({ store, asset: asset(2), heldCopy: { compare: 'exact' } }))
      .resolves.toBe('applied');

    expect(writes).toHaveBeenCalledOnce();
    expect(await rows(store, assertionGraph)).toContain('http://example.com/entity/0 http://example.com/value "v2-0"');
  });

  it.each([true, false])('writes, as before, when the store refuses the held-copy read: counted %s', async (counts) => {
    const { store, writes } = await heldCopy();
    const query = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation(async (sparql: string, options?: QueryOptions) => {
      if (options?.source?.endsWith('.heldCopy')) throw new Error('store busy');
      return query(sparql, options);
    });

    const onContentAdded = vi.fn();
    const replay = (version: number) => materializeVerifiedGraphScopedAsset({
      store, asset: asset(version), heldCopy: policy(counts, onContentAdded),
      options: { source: 'agent.durableSync.graphScopedMaterialization' },
    });
    await expect(replay(1)).resolves.toBe('applied');

    expect(writes).toHaveBeenCalledOnce();
    // Nothing says that the node lacked any of it. A newer version it did lack.
    expect(onContentAdded).not.toHaveBeenCalled();
    await expect(replay(2)).resolves.toBe('applied');
    expect(onContentAdded).toHaveBeenCalledTimes(counts ? 1 : 0);
  });

  it.each(counted([
    { name: 'the operation is cancelled during the held-copy read', cancel: true, failure: Object.assign(new Error('cancelled'), { name: 'AbortError' }) },
    { name: 'the operation is cancelled while the store refuses that read', cancel: true, failure: new Error('store busy') },
    { name: 'the store itself cancels that read', cancel: false, failure: Object.assign(new Error('closing'), { name: 'AbortError' }) },
  ]))('stops without writing when $name: counted $counts', async ({ cancel, failure, counts }) => {
    const { store, writes } = await heldCopy();
    const onContentAdded = vi.fn();
    const controller = new AbortController();
    const query = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation(async (sparql: string, options?: QueryOptions) => {
      if (options?.source?.endsWith('.heldCopy')) {
        if (cancel) controller.abort(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
        throw failure;
      }
      return query(sparql, options);
    });

    await expect(materializeVerifiedGraphScopedAsset({
      store, asset: asset(), heldCopy: policy(counts, onContentAdded), options: { signal: controller.signal },
    })).rejects.toMatchObject({ name: 'AbortError' });

    expect(writes).not.toHaveBeenCalled();
    expect(onContentAdded).not.toHaveBeenCalled();
  });
});

describe('counting an unchanged recovery write', () => {
  it('counts it as a held asset and as committed for an exact request, not as inserted data', async () => {
    const accumulator = createDurableSyncAccumulator();
    const committed: string[] = [];
    const consume = materializedAssetConsumer({
      context: { ctx: createOperationContext('sync'), logDebug: () => {}, logWarn: () => {} },
      materialize: async () => 'unchanged',
      accumulator,
      committedExactAssetUals: committed,
    });

    await consume(asset(), Date.now() + 1_000);

    expect(committed).toEqual([ual]);
    expect(accumulator.diagnosticsSnapshot()).toMatchObject({
      verifiedHeldAssets: 1, insertedTriples: 0, insertedDataTriples: 0, insertedMetaTriples: 0,
    });
  });

  /** The recovery's store step for one asset, over `store`, as an agent wires it to its progress. */
  function storeStep(recovered: VerifiedGraphScopedAsset, store: unknown = {}) {
    const reconcile = vi.fn(async () => {});
    const timings: string[] = [];
    const progress = new DurableRecoveryProgress(syncScopeOwner(contextGraphId).syncScope);
    const subscription = { onChainId: '1' };
    const ports = {
      store: () => store,
      isClosed: () => false,
      subscription: () => subscription,
      bindingGeneration: () => 0,
      isBindingGenerationCurrent: () => true,
      track: () => {},
      recordDrops: () => {},
      logTiming: (_ctx: unknown, message: string) => { timings.push(message); },
      reconcile,
      assetStored: (id: string) => progress.assetStored(id),
    } as unknown as RecoveryMaterializationPorts;
    const authority = {
      coalescing: 'owner-only', admitVerifiedPage() {}, isRegisteredPublic: () => true,
      authenticate: async () => ({ asset: recovered, onChainContextGraphId: '1' }),
    } as unknown as DurableRecoveryAuthority;
    const scope = new RecoveryMaterializationOwner(ports).forOperation({
      ctx: createOperationContext('sync'), contextGraphId, authority,
    });
    return {
      reconcile, timings,
      run: () => scope.storeGraphScopedAsset({ asset: recovered, authenticationDeadline: Date.now() + 2_000 }),
    };
  }

  it('keeps held copies in recovery and gives them the twin housekeeping a written copy gets', async () => {
    const recovered = asset();
    const { reconcile, timings, run } = storeStep(recovered);
    const materialize = vi.spyOn(materialization, 'materializeVerifiedGraphScopedAsset')
      .mockImplementation(async () => 'unchanged');
    syncProgressUsage.reset();

    await expect(run()).resolves.toBe('unchanged');

    expect(materialize.mock.calls[0]![0]).toMatchObject({ heldCopy: { compare: 'content' } });
    expect(reconcile).toHaveBeenCalledWith(recovered, expect.anything());
    expect(timings.at(-1)).toMatch(/outcome=unchanged$/);

    expect(syncProgressUsage.take()).toMatchObject({ assetsStored: 0, storedGraphs: 0 });
  });

  it('counts an asset once when recovery reads it again and the store writes one of its values differently', async () => {
    const base = asset();
    const { run } = storeStep({ ...base, dataQuads: [...base.dataQuads, { ...base.dataQuads[0]!,
      predicate: 'http://example.com/at', object: `"2026-11-19T08:00:00.000Z"^^<${XSD_DATE_TIME}>` }] }, new OxigraphStore());
    syncProgressUsage.reset();

    await expect(run()).resolves.toBe('applied');
    await expect(run()).resolves.toBe('applied');

    expect(syncProgressUsage.take()).toMatchObject({ assetsStored: 1, storedGraphs: 1 });
  });

  it('counts an asset in one interval only when the store keeps two of its rows as one, though every read writes it again', async () => {
    const base = asset();
    const integer = (value: string) => ({ ...base.dataQuads[0]!, predicate: 'http://example.com/typed', object: `"${value}"^^<${XSD}integer>` });
    const store = new OxigraphStore();
    const writes = vi.spyOn(store, 'replaceGraphAndSubject');
    const { run } = storeStep({ ...base, dataQuads: [...base.dataQuads, integer('01'), integer('1')] }, store);
    syncProgressUsage.reset();

    const lines: number[] = [];
    for (let interval = 0; interval < 3; interval += 1) {
      await expect(run()).resolves.toBe('applied');
      lines.push(syncProgressUsage.take().assetsStored);
    }

    expect(lines).toEqual([1, 0, 0]);
    expect(writes).toHaveBeenCalledTimes(3);
  });

  it('counts an asset that lacked a row or had a wrong value, and none that is older than the stored one', async () => {
    const store = new OxigraphStore();
    await storeStep(asset(2), store).run();
    syncProgressUsage.reset();
    await expect(storeStep(asset(1), store).run()).resolves.toBe('stale');
    expect(syncProgressUsage.take().assetsStored).toBe(0);
    for (const wrong of [[], [{ ...dataQuads(2)[0]!, object: '"wrong"' }]]) {
      await store.delete([dataQuads(2)[0]!]);
      await store.insert(wrong);
      await expect(storeStep(asset(2), store).run()).resolves.toBe('applied');
      expect(syncProgressUsage.take()).toMatchObject({ assetsStored: 1, storedGraphs: 1 });
    }
  });
});
