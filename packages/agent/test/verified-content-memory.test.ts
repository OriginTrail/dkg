import { afterEach, describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { VERIFIED_CONTENT_TTL_MS, VerifiedContentMemory } from '../src/internal/verified-content-memory.js';
import { StoreContentFence } from '../src/internal/store-content-fence.js';
import { createMutationObservedStore } from '../src/internal/context-graph-cache-invalidating-store.js';
import { createObservedStoreMutation } from '../src/internal/observed-store-mutation.js';
import { DOWNLOAD_WAIT_FIRST_MS, DOWNLOAD_WAIT_MAX_MS, DurableDownloadWait } from '../src/sync/durable-download-wait.js';

const content = { claimedRootHex: 'aa', publicTripleCount: 3 };
afterEach(() => { vi.useRealTimers(); });

describe('verified content memory', () => {
  it('answers only for the same root, private root and number of rows, and for an hour', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const memory = new VerifiedContentMemory();
    const known = () => memory.recall('cg', 'urn:g', content);
    for (const other of [{ ...content, claimedRootHex: 'bb' }, { ...content, publicTripleCount: 4 }, { ...content, privateRootHex: 'cc' }]) {
      memory.remember('cg', 'urn:g', content, 'digest');
      expect(known()).toBe('digest');
      expect(memory.recall('cg', 'urn:g', other)).toBeUndefined();
      // The graph now belongs to another version: the earlier answer is gone, too.
      expect(known()).toBeUndefined();
    }
    memory.remember('cg', 'urn:g', content, 'digest');
    vi.setSystemTime(Date.now() + VERIFIED_CONTENT_TTL_MS);
    expect(known()).toBeUndefined();
  });

  it('forgets everything with a replaced store', () => {
    const memory = new VerifiedContentMemory();
    memory.remember('cg', 'urn:g', content, 'digest', 1);
    expect(memory.recall('cg', 'urn:g', content, 1)).toBe('digest');
    expect(memory.recall('cg', 'urn:g', content, 2)).toBeUndefined();
    expect(memory.recall('cg', 'urn:g', content, 1)).toBeUndefined();
  });

  it('makes room with the context graph checked longest ago, and keeps the first part of one that is too large', () => {
    const memory = new VerifiedContentMemory({ maxGraphs: 3 });
    memory.remember('old', 'urn:old', content, 'digest');
    memory.remember('other', 'urn:other', content, 'digest');
    for (const n of [1, 2, 3, 4]) memory.remember('large', `urn:large:${n}`, content, 'digest');
    expect(memory.recall('old', 'urn:old', content)).toBeUndefined();
    expect(memory.recall('other', 'urn:other', content)).toBeUndefined();
    expect([1, 2, 3, 4].map(n => memory.recall('large', `urn:large:${n}`, content))).toEqual(['digest', 'digest', 'digest', undefined]);
  });

  it('leaves a graph whose read did not end for last until it was read', () => {
    const memory = new VerifiedContentMemory();
    memory.noteUnfinished('urn:g');
    expect(memory.wasUnfinished('urn:g')).toBe(true);
    memory.remember('cg', 'urn:g', content, 'digest');
    expect(memory.wasUnfinished('urn:g')).toBe(false);
    for (let n = 0; n <= 1_000; n += 1) memory.noteUnfinished(`urn:${n}`);
    expect(memory.wasUnfinished('urn:0')).toBe(false);
    expect(memory.wasUnfinished('urn:1000')).toBe(true);
  });
});

describe('the store content fence', () => {
  const scope = { graphs: ['urn:a', 'urn:b'], metadataGraph: 'urn:meta', subjects: ['urn:asset'] };
  function fixture() {
    const raw = new OxigraphStore();
    const fence = new StoreContentFence();
    const store = createMutationObservedStore(raw, createObservedStoreMutation(() => {}, fence));
    const known = () => {
      const proof = fence.openScope(scope)!;
      try { return ['urn:a', 'urn:b'].filter(graph => proof.verified.recall('cg', graph, content) !== undefined); } finally { proof.close(); }
    };
    const verify = () => {
      const proof = fence.openScope(scope)!;
      for (const graph of scope.graphs) proof.verified.remember('cg', graph, content, 'digest');
      proof.close();
    };
    return { raw, fence, store, known, verify };
  }

  it('forgets the graphs a write names, and all graphs when it names none', async () => {
    const { store, known, verify } = fixture();
    verify();
    await store.insert([{ subject: 'urn:s', predicate: 'urn:p', object: '"1"', graph: 'urn:other' }]);
    expect(known()).toEqual(['urn:a', 'urn:b']);
    await store.update!('INSERT DATA { GRAPH <urn:b> { <urn:s> <urn:p> "1" } }', { writtenGraphs: ['urn:b'] });
    expect(known()).toEqual(['urn:a']);
    verify();
    await store.dropGraph('urn:a');
    expect(known()).toEqual(['urn:b']);
    verify();
    await store.update!('INSERT DATA { GRAPH <urn:other> { <urn:s> <urn:p> "1" } }');
    expect(known()).toEqual([]);
    await store.close();
  });

  it('remembers nothing through a proof that a write ended', async () => {
    const { store, fence, known } = fixture();
    const proof = fence.openScope(scope)!;
    await store.insert([{ subject: 'urn:s', predicate: 'urn:p', object: '"1"', graph: 'urn:a' }]);
    expect(() => proof.verified.remember('cg', 'urn:a', content, 'digest')).toThrow('content changed');
    expect(() => proof.verified.recall('cg', 'urn:a', content)).toThrow('content changed');
    proof.close();
    expect(known()).toEqual([]);
    await store.close();
  });

  it('keeps an update with an unknown outcome to the graphs it names', async () => {
    const { raw, store, fence } = fixture();
    const timeout = Object.assign(new Error('timed out'), { code: 'STORE_OPERATION_TIMEOUT', outcome: 'indeterminate' });
    const update = vi.spyOn(raw, 'update').mockRejectedValue(timeout);
    await expect(store.update!('…', { writtenGraphs: ['urn:elsewhere'] })).rejects.toThrow('timed out');
    const proof = fence.openScope(scope);
    expect(proof).toBeDefined();
    proof!.close();
    for (const writtenGraphs of [['not an iri'], ['urn:elsewhere', 'urn:a']]) {
      await expect(store.update!('…', { writtenGraphs })).rejects.toThrow('timed out');
      expect(fence.openScope(scope)).toBeUndefined();
    }
    update.mockRestore();
    await store.close();
  });

  it('keeps a prefix delete to its own graph, also with an unknown outcome', async () => {
    const { raw, store, fence, known, verify } = fixture();
    verify();
    await store.deleteBySubjectPrefix('urn:other', 'urn:s');
    expect(known()).toEqual(['urn:a', 'urn:b']);
    await store.deleteBySubjectPrefix('urn:a', 'urn:s');
    expect(known()).toEqual(['urn:b']);
    const remove = vi.spyOn(raw, 'deleteBySubjectPrefix').mockRejectedValue(
      Object.assign(new Error('timed out'), { code: 'STORE_OPERATION_TIMEOUT', outcome: 'indeterminate' }));
    await expect(store.deleteBySubjectPrefix('urn:other', 'urn:s')).rejects.toThrow('timed out');
    expect(known()).toEqual(['urn:b']);
    await expect(store.deleteBySubjectPrefix('urn:a', 'urn:s')).rejects.toThrow('timed out');
    expect(fence.openScope(scope)).toBeUndefined();
    remove.mockRestore();
    await store.close();
  });
});

describe('the wait after a full download that changed nothing', () => {
  it('doubles up to its limit, and ends with a check that had a result or a download that stored something', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const generation = `sha256:${'a'.repeat(64)}` as const;
    const wait = new DurableDownloadWait();
    const nothingNew = { undecided: true, insertedDataTriples: 0, generation };
    expect(wait.confirmedGeneration('cg')).toBeUndefined();
    for (const ms of [DOWNLOAD_WAIT_FIRST_MS, 2 * DOWNLOAD_WAIT_FIRST_MS, DOWNLOAD_WAIT_MAX_MS, DOWNLOAD_WAIT_MAX_MS]) {
      wait.recordCompleted('cg', nothingNew);
      vi.setSystemTime(Date.now() + ms - 1);
      expect(wait.confirmedGeneration('cg')).toBe(generation);
      expect(wait.confirmedGeneration('other')).toBeUndefined();
      vi.setSystemTime(Date.now() + 1);
      expect(wait.confirmedGeneration('cg')).toBeUndefined();
    }
    for (const end of [{ ...nothingNew, undecided: false }, { ...nothingNew, insertedDataTriples: 5 }, { ...nothingNew, generation: undefined }]) {
      wait.recordCompleted('cg', nothingNew);
      wait.recordCompleted('cg', end);
      expect(wait.confirmedGeneration('cg')).toBeUndefined();
    }
  });
});
