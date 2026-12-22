/**
 * PR #845 review #7 (@branarakic) — TOCTOU in the materialization version
 * guard. `restateLabelGraphForUpdate` / `restateKaPartition` perform many
 * awaited mutations between `shouldApplyMaterialization` and
 * `writeMaterializedVersion`. Three independent async writers
 * (publishFromSharedMemory, FinalizationHandler, restate*) can all pass the
 * check while NO version is stamped, then one materialises a newer state,
 * then a stale writer resumes mid-sequence and clobbers it.
 *
 * `withMaterializationLock` serialises that whole sequence per-(metaGraph,
 * ual) so the check + work + stamp is effectively atomic on a single node.
 * These tests cover both the lock primitive directly and the
 * concurrent-writer integration behaviour.
 */
import { describe, it, expect } from 'vitest';
import { OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import {
  V10MerkleTree, hashTripleV10,
} from '@origintrail-official/dkg-core';
import {
  withMaterializationLock,
  restateLabelGraphForUpdate,
  readMaterializedVersion,
  writeMaterializedVersion,
} from '../src/index.js';

const DKG = 'http://dkg.io/ontology/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';

const CG = 'lock-cg';
const UAL = `did:dkg:hardhat/0xabcd/9001`;
const LABEL_META = `did:dkg:context-graph:${CG}/_meta`;
const LABEL_DATA = `did:dkg:context-graph:${CG}`;

function payload(root: string, value: string): Map<string, Quad[]> {
  return new Map([[root, [{ subject: root, predicate: 'urn:p', object: `"${value}"`, graph: '' }]]]);
}

function merkleFor(root: string, value: string): Uint8Array {
  return new V10MerkleTree([hashTripleV10(root, 'urn:p', `"${value}"`)]).root;
}

describe('withMaterializationLock — serialises check + write per (metaGraph, ual)', () => {
  it('refuses recovery immediately without leaving a waiter behind the active writer', async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let attempts = 0;
    const recover = () => withMaterializationLock(LABEL_META, UAL, async () => { attempts++; }, {
      onBusy: () => { throw new Error('busy'); },
    });
    let nested!: Promise<void>;
    const writer = withMaterializationLock(LABEL_META, UAL, () => {
      nested = recover();
      return hold;
    });
    try {
      await expect(nested).rejects.toThrow('busy');
      await expect(recover()).rejects.toThrow('busy');
    } finally {
      release();
      await writer;
    }
    await recover();
    expect(attempts).toBe(1);
  });

  it('runs two same-key callers sequentially (never concurrently)', async () => {
    const enters: number[] = [];
    const exits: number[] = [];
    let id = 0;

    async function task(): Promise<void> {
      const myId = ++id;
      await withMaterializationLock(LABEL_META, UAL, async () => {
        enters.push(myId);
        await new Promise((r) => setTimeout(r, 25));
        exits.push(myId);
      });
    }

    await Promise.all([task(), task(), task()]);

    // Each enter is immediately followed by its own exit — never interleaved.
    expect(enters).toHaveLength(3);
    expect(exits).toHaveLength(3);
    for (let i = 0; i < enters.length; i++) {
      expect(enters[i]).toBe(exits[i]);
    }
  });

  it('runs callers on DIFFERENT keys concurrently', async () => {
    const enters: string[] = [];
    let activeA = 0, activeB = 0, maxConcurrent = 0;

    async function task(meta: string, tag: string): Promise<void> {
      await withMaterializationLock(meta, UAL, async () => {
        enters.push(tag);
        if (tag.startsWith('a')) activeA++; else activeB++;
        maxConcurrent = Math.max(maxConcurrent, activeA + activeB);
        await new Promise((r) => setTimeout(r, 20));
        if (tag.startsWith('a')) activeA--; else activeB--;
      });
    }

    await Promise.all([
      task(`${LABEL_META}/a`, 'a1'),
      task(`${LABEL_META}/b`, 'b1'),
      task(`${LABEL_META}/a`, 'a2'),
      task(`${LABEL_META}/b`, 'b2'),
    ]);

    // Two distinct keys should let at least 2 callers run at once.
    expect(maxConcurrent).toBeGreaterThanOrEqual(2);
  });

  it('does NOT poison the next caller when fn throws', async () => {
    let secondRan = false;
    await expect(
      withMaterializationLock(LABEL_META, UAL, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await withMaterializationLock(LABEL_META, UAL, async () => {
      secondRan = true;
    });
    expect(secondRan).toBe(true);
  });

  it('lets an aborted waiter leave without bypassing the active same-key writer', async () => {
    let releaseOwner!: () => void;
    const ownerGate = new Promise<void>((resolve) => { releaseOwner = resolve; });
    const owner = withMaterializationLock(LABEL_META, UAL, async () => ownerGate);
    const controller = new AbortController();
    let waiterRan = false;
    const waiter = withMaterializationLock(LABEL_META, UAL, async () => {
      waiterRan = true;
    }, { signal: controller.signal });

    await Promise.resolve();
    controller.abort();
    await expect(waiter).rejects.toMatchObject({ name: 'AbortError' });
    expect(waiterRan).toBe(false);

    let successorRan = false;
    const successor = withMaterializationLock(LABEL_META, UAL, async () => {
      successorRan = true;
    });
    await Promise.resolve();
    expect(successorRan).toBe(false);

    releaseOwner();
    await Promise.all([owner, successor]);
    expect(successorRan).toBe(true);
  });

  it('waits for an entered atomic writer even when its signal aborts', async () => {
    const controller = new AbortController();
    let release!: () => void;
    let entered!: () => void;
    const enteredGate = new Promise<void>((resolve) => { entered = resolve; });
    const workGate = new Promise<void>((resolve) => { release = resolve; });
    let settled = false;
    const owner = withMaterializationLock(LABEL_META, UAL, async () => {
      entered();
      await workGate;
      return 'committed';
    }, { signal: controller.signal }).finally(() => { settled = true; });

    await enteredGate;
    controller.abort();
    await Promise.resolve();
    expect(settled).toBe(false);

    release();
    await expect(owner).resolves.toBe('committed');
  });
});

/**
 * Integration: two concurrent restates on the same KA, the older one is
 * deliberately slowed via a delaying store wrapper. Without the lock, both
 * `shouldApplyMaterialization` reads see "no version yet" → both proceed
 * past the guard → the slower (stale, older block) one finishes LAST,
 * overwriting the newer one. With the lock, they serialise.
 */
describe('restateLabelGraphForUpdate — TOCTOU lock holds under concurrent writers', () => {
  /**
   * Store wrapper that injects a one-shot delay into the FIRST call into
   * `deleteByPattern`. Targeted enough to widen the lock-vs-no-lock race
   * without breaking other store ops.
   */
  function makeSlowStore(inner: TripleStore, delayMs: number): TripleStore {
    let armed = true;
    return new Proxy(inner, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === 'deleteByPattern' && typeof value === 'function') {
          return async function (...args: unknown[]): Promise<void> {
            if (armed) {
              armed = false;
              await new Promise((r) => setTimeout(r, delayMs));
            }
            return (value as (...a: unknown[]) => Promise<void>).apply(target, args);
          };
        }
        return value;
      },
    }) as TripleStore;
  }

  it('serialises two writers — newer always wins, stale becomes a no-op', async () => {
    const store = new OxigraphStore();

    // Seed minimal label _meta so restateLabelGraphForUpdate has rows to repoint.
    await store.insert([
      { subject: UAL, predicate: `${DKG}batchId`, object: `"9001"^^<${XSD}integer>`, graph: LABEL_META },
      { subject: `${UAL}/1`, predicate: `${RDF}type`, object: `${DKG}KnowledgeAsset`, graph: LABEL_META },
      { subject: `${UAL}/1`, predicate: `${DKG}partOf`, object: UAL, graph: LABEL_META },
      { subject: `${UAL}/1`, predicate: `${DKG}rootEntity`, object: 'urn:root:orig', graph: LABEL_META },
    ]);
    await store.insert([
      { subject: 'urn:root:orig', predicate: 'urn:p', object: '"orig"', graph: LABEL_DATA },
    ]);

    const slow = makeSlowStore(store, 50);

    // Start the STALE (older) writer first against the slow proxy — its
    // very first mutation will sleep 50ms inside the lock, giving the
    // newer writer time to queue.
    const stalePromise = restateLabelGraphForUpdate({
      store: slow, dataGraph: LABEL_DATA, metaGraph: LABEL_META, ual: UAL,
      merkleRoot: merkleFor('urn:root:stale', 'stale'),
      payloadByRoot: payload('urn:root:stale', 'stale'),
      version: { blockNumber: 100, txIndex: 0 },
    });

    // Tiny yield so the stale call enters the lock first.
    await new Promise((r) => setTimeout(r, 5));

    // NEWER writer enters next — it MUST wait for the stale one to release.
    const newerPromise = restateLabelGraphForUpdate({
      store, dataGraph: LABEL_DATA, metaGraph: LABEL_META, ual: UAL,
      merkleRoot: merkleFor('urn:root:newer', 'newer'),
      payloadByRoot: payload('urn:root:newer', 'newer'),
      version: { blockNumber: 200, txIndex: 0 },
    });

    const [staleApplied, newerApplied] = await Promise.all([stalePromise, newerPromise]);
    // Stale ran first and applied (no prior version), newer ran after and applied.
    expect(staleApplied).toBe(true);
    expect(newerApplied).toBe(true);

    // The final state must be the NEWER one — the older writer must not
    // have clobbered it.
    expect(await readMaterializedVersion(store, LABEL_META, UAL))
      .toEqual({ blockNumber: 200, txIndex: 0 });
    const dataRes = await store.query(
      `SELECT ?s ?o WHERE { GRAPH <${LABEL_DATA}> { ?s <urn:p> ?o } }`,
    );
    expect(dataRes.type).toBe('bindings');
    if (dataRes.type === 'bindings') {
      // Only the newer payload survives.
      expect(dataRes.bindings.map((b) => b['s'])).toEqual(['urn:root:newer']);
      expect(dataRes.bindings[0]['o']).toBe('"newer"');
    }
  });

  it('reversed order — newer wins even when scheduled first', async () => {
    const store = new OxigraphStore();
    await store.insert([
      { subject: UAL, predicate: `${DKG}batchId`, object: `"9001"^^<${XSD}integer>`, graph: LABEL_META },
      { subject: `${UAL}/1`, predicate: `${RDF}type`, object: `${DKG}KnowledgeAsset`, graph: LABEL_META },
      { subject: `${UAL}/1`, predicate: `${DKG}partOf`, object: UAL, graph: LABEL_META },
      { subject: `${UAL}/1`, predicate: `${DKG}rootEntity`, object: 'urn:root:orig', graph: LABEL_META },
    ]);

    const slow = makeSlowStore(store, 50);

    // Newer writer hits the slow store first.
    const newerPromise = restateLabelGraphForUpdate({
      store: slow, dataGraph: LABEL_DATA, metaGraph: LABEL_META, ual: UAL,
      merkleRoot: merkleFor('urn:root:newer', 'newer'),
      payloadByRoot: payload('urn:root:newer', 'newer'),
      version: { blockNumber: 200, txIndex: 0 },
    });
    await new Promise((r) => setTimeout(r, 5));
    // Stale writer queues behind.
    const stalePromise = restateLabelGraphForUpdate({
      store, dataGraph: LABEL_DATA, metaGraph: LABEL_META, ual: UAL,
      merkleRoot: merkleFor('urn:root:stale', 'stale'),
      payloadByRoot: payload('urn:root:stale', 'stale'),
      version: { blockNumber: 100, txIndex: 0 },
    });

    const [newerApplied, staleApplied] = await Promise.all([newerPromise, stalePromise]);
    expect(newerApplied).toBe(true);
    // Stale waits for the lock, re-reads the materialised version, finds
    // the newer one already stamped, and bows out cleanly.
    expect(staleApplied).toBe(false);

    expect(await readMaterializedVersion(store, LABEL_META, UAL))
      .toEqual({ blockNumber: 200, txIndex: 0 });
  });

  it('seeded prior version — stale concurrent attempt never enters work', async () => {
    const store = new OxigraphStore();
    await store.insert([
      { subject: UAL, predicate: `${DKG}batchId`, object: `"9001"^^<${XSD}integer>`, graph: LABEL_META },
      { subject: `${UAL}/1`, predicate: `${RDF}type`, object: `${DKG}KnowledgeAsset`, graph: LABEL_META },
      { subject: `${UAL}/1`, predicate: `${DKG}partOf`, object: UAL, graph: LABEL_META },
      { subject: `${UAL}/1`, predicate: `${DKG}rootEntity`, object: 'urn:root:current', graph: LABEL_META },
    ]);
    await writeMaterializedVersion(store, LABEL_META, UAL, { blockNumber: 300, txIndex: 7 });

    // Two stale-vs-stale writers, both at lower versions, fire concurrently.
    const a = restateLabelGraphForUpdate({
      store, dataGraph: LABEL_DATA, metaGraph: LABEL_META, ual: UAL,
      merkleRoot: merkleFor('urn:root:a', 'a'),
      payloadByRoot: payload('urn:root:a', 'a'),
      version: { blockNumber: 100, txIndex: 0 },
    });
    const b = restateLabelGraphForUpdate({
      store, dataGraph: LABEL_DATA, metaGraph: LABEL_META, ual: UAL,
      merkleRoot: merkleFor('urn:root:b', 'b'),
      payloadByRoot: payload('urn:root:b', 'b'),
      version: { blockNumber: 200, txIndex: 0 },
    });
    expect(await Promise.all([a, b])).toEqual([false, false]);

    // Materialised version unchanged — neither stale writer clobbered it.
    expect(await readMaterializedVersion(store, LABEL_META, UAL))
      .toEqual({ blockNumber: 300, txIndex: 7 });
  });
});

describe('group materialization locks', () => {
  it('deduplicates reversed inputs and shares exclusion with singleton writers', async () => {
    const { withMaterializationLocks } = await import('../src/materialization-lock-group.js');
    const a = { metaGraph: 'urn:group-lock', ual: 'a' }, b = { ...a, ual: 'b' };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const order: string[] = [];
    const first = withMaterializationLocks([b, a, b], async () => { order.push('group'); await gate; order.push('released'); });
    const singleton = withMaterializationLock(a.metaGraph, a.ual, async () => { order.push('single'); });
    const reverse = withMaterializationLocks([a, b], async () => { order.push('reverse'); });
    expect(order).toEqual(['group']);
    release(); await Promise.all([first, singleton, reverse]);
    expect(order).toEqual(['group', 'released', 'single', 'reverse']);
  });
});

it('finishes opposite-order groups contending on a held singleton member', async () => {
  const { withMaterializationLocks } = await import('../src/materialization-lock-group.js');
  const a = { metaGraph: 'urn:interleaved-group-lock', ual: 'a' }, b = { ...a, ual: 'b' };
  const stop = new AbortController();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const order: string[] = [];
  const single = withMaterializationLock(b.metaGraph, b.ual, async () => { order.push('single'); await held; });
  const reversed = withMaterializationLocks([b, a], async () => { order.push('reversed'); }, { signal: stop.signal });
  const forward = withMaterializationLocks([a, b], async () => { order.push('forward'); }, { signal: stop.signal });
  const completed = Promise.all([single, reversed, forward]);
  const deadline = setTimeout(() => stop.abort(new Error('group lock deadline')), 1000);
  try {
    expect(order).toEqual(['single']);
    release();
    await completed;
    expect(order).toEqual(['single', 'reversed', 'forward']);
  } finally {
    clearTimeout(deadline); stop.abort(); release();
    await Promise.allSettled([single, reversed, forward]);
  }
});
