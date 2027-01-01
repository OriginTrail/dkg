import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryLayer, contextGraphDataUri, contextGraphLayerUri, contextGraphMetaUri, contextGraphSubGraphUri } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import { extractV10KCFromStore } from '@origintrail-official/dkg-random-sampling';
import { type Quad } from '@origintrail-official/dkg-storage';
import { reconcileContextGraph } from '../src/chain-reconciler.js';
import { FinalizationHandler } from '../src/finalization-handler.js';
import { createCursorState } from '../src/reconcile-cursor.js';
import { createRetireConfirmedGraphScopedSwmTwinIfOrphaned } from '../src/sync/requester/finalized-swm-twin-reconciliation.js';
import {
  createLegacyAsset, CG, ON_CHAIN_CG, AUTHOR, NUMBER, KA_ID, UAL, DKG, LOWER_CASE_SHARE, CHECKSUM_SHARE, PUBLISHED, ROWS, EXTRA, classify,
} from './_helpers/legacy-asset.js';

type Fixture = ReturnType<typeof createLegacyAsset>;
let store: Fixture['store'];
let chain: Fixture['chain'];
let handler: Fixture['handler'];
let insert: Fixture['insert'];
let seedOldShare: Fixture['seedOldShare'];
let markPublished: Fixture['markPublished'];
let listMixedMembership: Fixture['listMixedMembership'];
let reconcile: Fixture['reconcile'];
beforeEach(() => { ({ store, chain, handler, insert, seedOldShare, markPublished, listMixedMembership, reconcile } = createLegacyAsset()); });
afterEach(async () => {
  vi.restoreAllMocks();
  await store.close();
});

describe('a published asset held only as an old share', () => {
  it('skips a matching default share when the only inferred namespace is invalid', async () => {
    await listMixedMembership();
    await insert(contextGraphDataUri(CG), ROWS);
    await seedOldShare(ROWS);
    await store.insert([{ subject: UAL, predicate: DKG + 'subGraphName', object: '"bad/name"', graph: contextGraphMetaUri(CG) }]);
    const read = vi.spyOn(store, 'query');
    await expect(reconcile(handler())).resolves.toBe('no-swm');
    expect(read.mock.calls.some(([, options]) => options?.source?.startsWith('agent.finalization.oldShare'))).toBe(false);
    await expect(store.countQuads(CHECKSUM_SHARE)).resolves.toBe(ROWS.length);
  });

  it.each([
    ['in checksum spelling', CHECKSUM_SHARE],
    ['in lower case', LOWER_CASE_SHARE],
  ])('gets its published copy from a share graph %s, and the write itself leaves the share', async (_name, graph) => {
    await seedOldShare(ROWS, graph);
    const retire = vi.fn(async () => {});
    const target = handler({ reconcileConfirmedGraphScopedSwmTwin: retire });

    await expect(classify(target)).resolves.toEqual({ kind: 'present' });
    await expect(reconcile(target)).resolves.toBe('promoted');

    await expect(store.countQuads(PUBLISHED)).resolves.toBe(ROWS.length);
    await expect(store.countQuads(graph)).resolves.toBe(ROWS.length);
    expect(retire).not.toHaveBeenCalled();
    await expect(classify(target)).resolves.toEqual({ kind: 'confirmed-vm', layout: 'graph-scoped' });
  });

  /** As in the agent: what lies in the share graphs of the asset goes, unless it has a record of its own. */
  const givesUpShares = (retire = async () => { await store.dropGraph(CHECKSUM_SHARE); await store.dropGraph(LOWER_CASE_SHARE); }) => handler({
    retireConfirmedGraphScopedSwmTwinIfOrphaned: createRetireConfirmedGraphScopedSwmTwinIfOrphaned({ store, writeLocks: new Map(), retire }),
  });
  /** Passes of the reconciler over a Context Graph with this one asset. */
  const passes = (target: FinalizationHandler) => {
    const visits: string[] = [];
    const cursor = createCursorState();
    return { visits, pass: () => reconcileContextGraph({
      getKCCount: async () => 1, getHeadBlock: async () => 200, confirmationDepth: 5, persistWatermark: () => undefined, log: () => undefined,
      reconcileOrdinal: async () => {
        const outcome = await reconcile(target);
        visits.push(outcome);
        return outcome === 'promoted' || outcome === 'already-confirmed' ? { status: 'reconciled', blockNumber: 123 } : { status: 'pending' };
      },
    }, cursor, CG, ON_CHAIN_CG) };
  };

  it('gives up its share in the visit that stores the published copy, as the pass does not come back', async () => {
    await seedOldShare(ROWS);
    const target = givesUpShares();
    const { visits, pass } = passes(target);
    await pass();
    await pass();

    expect(visits).toEqual(['promoted']);
    await expect(store.countQuads(CHECKSUM_SHARE)).resolves.toBe(0);
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(ROWS.length);
    await expect(classify(target)).resolves.toEqual({ kind: 'confirmed-vm', layout: 'graph-scoped' });
  });

  it('keeps its share while the stored copy cannot be read back whole, and is visited again', async () => {
    await seedOldShare(ROWS);
    const query = store.query.bind(store);
    // A row of the published copy is lost before it is read back, once.
    let lost = false;
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      if (!lost && await store.countQuads(PUBLISHED) === ROWS.length) {
        lost = true;
        await store.delete([{ ...ROWS[0]!, graph: PUBLISHED }]);
      }
      return query(sparql, options);
    });
    const { visits, pass } = passes(givesUpShares());
    await pass();

    expect(lost).toBe(true);
    expect(visits).toEqual(['unverified']);
    await expect(store.countQuads(CHECKSUM_SHARE)).resolves.toBe(ROWS.length);
    await pass();
    expect(visits).toHaveLength(2);
    await expect(store.countQuads(CHECKSUM_SHARE)).resolves.toBe(ROWS.length);
  });

  it('is visited again when its share cannot be removed', async () => {
    await seedOldShare(ROWS);
    const drop = vi.fn(async () => { await store.dropGraph(CHECKSUM_SHARE); }).mockRejectedValueOnce(new Error('store is busy'));
    const { visits, pass } = passes(givesUpShares(drop));
    for (let count = 0; count < 3; count += 1) await pass();

    expect(visits).toEqual(['unverified', 'already-confirmed']);
    await expect(store.countQuads(CHECKSUM_SHARE)).resolves.toBe(0);
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(ROWS.length);
  });

  it.each([
    ['its other spelling', LOWER_CASE_SHARE, false],
    ['the graph that the copy was stored from, after the write', CHECKSUM_SHARE, true],
  ])('keeps its shares in every visit when there is a row in %s that the published copy lacks', async (_name, graph, late) => {
    await seedOldShare(ROWS);
    if (!late) await seedOldShare([EXTRA], graph);
    const query = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      if (late && await store.countQuads(PUBLISHED) > 0) await insert(graph, [EXTRA]);
      return query(sparql, options);
    });
    const target = givesUpShares();
    await expect(reconcile(target)).resolves.toBe('promoted');
    // A restart forgets that the asset is settled, and the local check sends it to the chain path again.
    await expect(classify(target)).resolves.toEqual({ kind: 'present' });
    await expect(reconcile(target)).resolves.toBe('already-confirmed');

    await expect(store.countQuads(PUBLISHED)).resolves.toBe(ROWS.length);
    await expect(store.countQuads(CHECKSUM_SHARE)).resolves.toBe(ROWS.length + (late ? 1 : 0));
    await expect(store.countQuads(LOWER_CASE_SHARE)).resolves.toBe(late ? 0 : 1);
  });

  it('keeps its shares when the question for more rows fails once', async () => {
    await seedOldShare(ROWS);
    await seedOldShare([EXTRA], LOWER_CASE_SHARE);
    const query = store.query.bind(store);
    let failed = false;
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      if (!failed && options?.source === 'agent.finalization.oldShare.more') {
        failed = true;
        throw new Error('store is busy');
      }
      return query(sparql, options);
    });
    const { visits, pass } = passes(givesUpShares());
    for (let count = 0; count < 3; count += 1) await pass();

    expect(visits).toEqual(['unverified', 'already-confirmed']);
    await expect(store.countQuads(CHECKSUM_SHARE)).resolves.toBe(ROWS.length);
    await expect(store.countQuads(LOWER_CASE_SHARE)).resolves.toBe(1);
  });

  it('can be proved from the stored copy, at the version the chain has', async () => {
    await seedOldShare(ROWS);
    await store.insert([{
      subject: contextGraphDataUri(CG), predicate: 'https://dkg.network/ontology#ContextGraphOnChainId',
      object: `"${ON_CHAIN_CG}"`, graph: contextGraphDataUri('ontology'),
    }]);
    chain.versions = 2n;
    await expect(extractV10KCFromStore(store, ON_CHAIN_CG, KA_ID)).rejects.toThrow();

    await expect(reconcile(handler())).resolves.toBe('promoted');

    await expect(extractV10KCFromStore(store, ON_CHAIN_CG, KA_ID)).resolves.toMatchObject({ ual: UAL });
    await expect(store.query(`ASK { GRAPH <${contextGraphMetaUri(CG)}> { <${UAL}> <${DKG}assertionVersion> ?v FILTER(STR(?v) = "2") } }`))
      .resolves.toEqual({ type: 'boolean', value: true });
  });

  it('uses a legacy name only as a read hint until independent namespace evidence exists', async () => {
    const name = 'requested';
    await listMixedMembership();
    await insert(contextGraphDataUri(CG), ROWS);
    await seedOldShare(ROWS, contextGraphLayerUri(CG, MemoryLayer.SharedWorkingMemory, AUTHOR, NUMBER, name));
    await store.insert([{ subject: UAL, predicate: DKG + 'subGraphName', object: '"requested"', graph: contextGraphMetaUri(CG) }]);
    const graph = contextGraphLayerUri(CG, MemoryLayer.VerifiableMemory, AUTHOR, NUMBER, name);
    const meta = contextGraphMetaUri(CG);
    await seedOldShare(ROWS, LOWER_CASE_SHARE);
    const authenticated = () => store.query(`ASK { GRAPH <${meta}> {
      <${UAL}> <${DKG}authenticatedSubGraphName> ?route
    } }`);
    const target = handler();
    await expect(reconcile(target)).resolves.toBe('no-swm');
    expect(await store.countQuads(graph)).toBe(0);
    expect(await store.countQuads(PUBLISHED)).toBe(0);
    expect(await authenticated()).toEqual({ type: 'boolean', value: false });

    // The local lifecycle independently establishes the name.
    await store.insert([
      { subject: 'urn:own', predicate: DKG + 'reservedUal', object: `"${UAL}"`, graph: meta },
      { subject: 'urn:own', predicate: DKG + 'subGraphName', object: '"requested"', graph: meta },
    ]);
    await expect(reconcile(target)).resolves.toBe('promoted');
    expect(await authenticated()).toEqual({ type: 'boolean', value: true });
    expect(await store.countQuads(graph)).toBe(ROWS.length);
    expect(await store.countQuads(PUBLISHED)).toBe(0);
  });

  it.each([-1, 0, 1_024])('checks all 1,025 roots and still tries a matching share (missing index %i)', async omitted => {
    const complete = omitted === -1;
    const rows = Array.from({ length: 1_025 }, (_, i) => ({ ...ROWS[0]!, subject: 'urn:entity:' + String(i).padStart(4, '0') }));
    const graph = contextGraphMetaUri(CG);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      ...rows.map(row => ({ subject: UAL, predicate: DKG + 'rootEntity', object: row.subject, graph })),
    ]);
    chain.leafCount = async () => rows.length;
    chain.root = computeFlatKCRootV10(rows, []);
    const held = rows.filter((_, index) => index !== omitted);
    expect(held).toHaveLength(complete ? 1_025 : 1_024);
    const read = vi.spyOn(store, 'query');
    await insert(contextGraphDataUri(CG), held);
    const target = handler();
    if (complete) {
      await expect(classify(target)).resolves.toEqual({ kind: 'confirmed-vm', layout: 'legacy' });
      await expect(reconcile(target)).resolves.toBe('already-confirmed');
    } else {
      await expect(classify(target)).resolves.toEqual({ kind: 'none' });
      await expect(reconcile(target)).resolves.toBe('no-swm');
      await seedOldShare(rows);
      await expect(reconcile(target)).resolves.toBe('promoted');
    }
    const probe = read.mock.calls.find(([, options]) => options?.source === 'agent.finalization.legacyRoute')![0];
    // Only the two-label ambiguity check may be capped. Remove that
    // subquery before looking for a cap on membership or the outer query.
    const membership = probe.replace(/subGraphName>[^{}]*\}\s*\}\s*LIMIT\s+2\s*\}/i, '');
    expect(membership).not.toMatch(/\bLIMIT\b/i);
  });

  it('retries a private snapshot without a local anchor and settles only against the chain', async () => {
    const graph = contextGraphMetaUri(CG);
    const privateRoot = new Uint8Array(32).fill(17);
    chain.root = computeFlatKCRootV10([], [privateRoot]);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: ROWS[0]!.subject, graph },
      { subject: UAL, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(privateRoot)}"`, graph },
    ]);
    const target = handler();
    await expect(classify(target)).resolves.toEqual({ kind: 'present' });
    const query = store.query.bind(store);
    const busy = vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
      if (opts?.source === 'agent.finalization.legacyPrivateMembers') throw new Error('busy');
      return query(sparql, opts);
    });
    const { pass, visits } = passes(target);
    await pass();
    expect(visits).toEqual(['unverified']);
    busy.mockRestore();
    await pass();
    await pass();
    expect(visits).toEqual(['unverified', 'already-confirmed']);
  });

  it.each(['agent.finalization.legacyRoute', 'agent.finalization.legacyPresence'])(
    'defers an inconclusive %s read without settling the ordinal', async source => {
      await listMixedMembership();
      const query = store.query.bind(store);
      const busy = vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
        if (opts?.source === source) throw new Error('busy');
        return query(sparql, opts);
      });
      await expect(classify(handler())).resolves.toEqual({ kind: 'present' });
      const { visits, pass } = passes(handler());
      await pass();
      expect(visits).toEqual(['unverified']);
      busy.mockRestore();
      await insert(contextGraphDataUri(CG), ROWS);
      await pass();
      expect(visits).toEqual(['unverified', 'already-confirmed']);
      await pass();
      expect(visits).toEqual(['unverified', 'already-confirmed']);
    },
  );

  it.each(['agent.finalization.legacyRoute', 'agent.finalization.legacyPresence'])(
    'keeps a matching share intact until %s succeeds', async source => {
      await listMixedMembership();
      await seedOldShare(ROWS, LOWER_CASE_SHARE);
      const query = store.query.bind(store);
      const busy = vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
        if (options?.source === source) throw new Error('busy');
        return query(sparql, options);
      });
      const target = handler();
      await expect(reconcile(target)).resolves.toBe('unverified');
      await expect(store.countQuads(LOWER_CASE_SHARE)).resolves.toBe(ROWS.length);
      await expect(store.countQuads(PUBLISHED)).resolves.toBe(0);
      busy.mockRestore();
      await expect(reconcile(target)).resolves.toBe('promoted');
      await expect(store.countQuads(PUBLISHED)).resolves.toBe(ROWS.length);
    },
  );

  it('gets its published copy although the older layout lists it, when the data is not there', async () => {
    await listMixedMembership();
    await insert(contextGraphDataUri(CG, ON_CHAIN_CG.toString()), ROWS.slice(1));
    await seedOldShare(ROWS);

    await expect(classify(handler())).resolves.toEqual({ kind: 'present' });
    await expect(reconcile(handler())).resolves.toBe('promoted');
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(ROWS.length);
  });

  it('repairs absent VM metadata even if every share row survives in the per-asset graph', async () => {
    await listMixedMembership();
    await insert(contextGraphDataUri(CG), [EXTRA, ...ROWS.slice(1)]);
    await insert(PUBLISHED, ROWS);
    const target = handler();
    await expect(classify(target)).resolves.toEqual({ kind: 'confirmed-vm', layout: 'legacy' });
    await seedOldShare(ROWS);
    await expect(classify(target)).resolves.toEqual({ kind: 'present' });
    await expect(reconcile(target)).resolves.toBe('promoted');
    await store.dropGraph(CHECKSUM_SHARE);
    await expect(classify(target)).resolves.toEqual({ kind: 'confirmed-vm', layout: 'graph-scoped' });
    await expect(reconcile(target)).resolves.toBe('already-confirmed');
  });

  it('verifies a matching old share when the VM still has the rows but the last entity link is gone', async () => {
    await store.insert([{ subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph: contextGraphMetaUri(CG) }]);
    await insert(PUBLISHED, ROWS);
    await seedOldShare(ROWS);
    const leafCount = vi.spyOn(chain, 'leafCount');
    const target = handler();
    await expect(reconcile(target)).resolves.toBe('promoted');
    expect(leafCount).toHaveBeenCalled();
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(ROWS.length);
    await store.dropGraph(CHECKSUM_SHARE);
    await expect(classify(target)).resolves.toEqual({ kind: 'confirmed-vm', layout: 'graph-scoped' });
    await expect(reconcile(target)).resolves.toBe('already-confirmed');
  });

  it('recovers a marker without membership from an exact root share despite a stale label', async () => {
    await markPublished();
    await store.insert([{ subject: UAL, predicate: DKG + 'subGraphName', object: '"archived"', graph: contextGraphMetaUri(CG) }]);
    await seedOldShare(ROWS, LOWER_CASE_SHARE);
    await expect(reconcile(handler())).resolves.toBe('promoted');
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(ROWS.length);
  });

  it.each([2, 8])('recovers from a verified old share despite %i stale labels without a marker', async count => {
    await seedOldShare(ROWS, LOWER_CASE_SHARE);
    await store.insert(Array.from({ length: count }, (_, i) => ({
      subject: UAL, predicate: DKG + 'subGraphName', object: `"old-${i}"`, graph: contextGraphMetaUri(CG),
    })));
    await expect(reconcile(handler())).resolves.toBe('promoted');
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(ROWS.length);
  });

  it('keeps the marker visible alongside many conflicting labels in one read', async () => {
    const graph = contextGraphMetaUri(CG);
    const labels = Array.from({ length: 8 }, (_, i) => `"old-${i}"`);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      ...labels.map(object => ({ subject: UAL, predicate: DKG + 'subGraphName', object, graph })),
    ]);
    const read = vi.spyOn(store, 'query');
    const target = handler();
    await expect(classify(target)).resolves.toEqual({ kind: 'none' });
    await seedOldShare(ROWS, LOWER_CASE_SHARE);
    await expect(reconcile(target)).resolves.toBe('no-swm');
    expect(read.mock.calls.filter(([, opts]) => opts?.source?.startsWith('agent.finalization.legacy'))).toHaveLength(2);
    expect(read.mock.calls.some(([, opts]) => opts?.source?.startsWith('agent.finalization.oldShare'))).toBe(false);
    await expect(store.countQuads(LOWER_CASE_SHARE)).resolves.toBe(ROWS.length);
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(0);
  });

  it('never promotes either share on the strength of an inferred replica name', async () => {
    const name = 'requested';
    const replica = contextGraphSubGraphUri(CG, name);
    const namedVm = contextGraphLayerUri(CG, MemoryLayer.VerifiableMemory, AUTHOR, NUMBER, name);
    await listMixedMembership();
    await store.insert([{ subject: UAL, predicate: DKG + 'subGraphName', object: '"requested"', graph: contextGraphMetaUri(CG) }]);
    await insert(replica, [EXTRA, ...ROWS.slice(1)]);
    await seedOldShare(ROWS, LOWER_CASE_SHARE);
    await seedOldShare(ROWS, contextGraphLayerUri(CG, MemoryLayer.SharedWorkingMemory, AUTHOR, NUMBER, name));
    const leafCount = vi.spyOn(chain, 'leafCount');
    const target = handler();
    // The inferred graph has a different value. Its payload fails the
    // supplied root and the label cannot authorize a share promotion.
    await expect(reconcile(target)).resolves.toBe('no-swm');
    await store.dropGraph(replica);
    await expect(reconcile(target)).resolves.toBe('no-swm');
    expect(leafCount).not.toHaveBeenCalled();
    await expect(store.countQuads(namedVm)).resolves.toBe(0);
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(0);
  });

  it('skips a redundant named share but verifies it once a replica row disappears', async () => {
    const name = 'requested';
    const graph = contextGraphSubGraphUri(CG, name);
    const vm = contextGraphLayerUri(CG, MemoryLayer.VerifiableMemory, AUTHOR, NUMBER, name);
    await listMixedMembership();
    // EXTRA keeps the first root present when its matching row goes away.
    await insert(graph, [...ROWS, EXTRA]);
    await seedOldShare(ROWS, contextGraphLayerUri(CG, MemoryLayer.SharedWorkingMemory, AUTHOR, NUMBER, name));
    const leafCount = vi.spyOn(chain, 'leafCount');
    const target = handler();
    await expect(reconcile(target, name)).resolves.toBe('already-confirmed');
    expect(leafCount).not.toHaveBeenCalled();
    expect(await store.countQuads(vm)).toBe(0);
    await store.delete([{ ...ROWS[0]!, graph }]);
    expect(await store.query(`ASK { GRAPH <${graph}> { <${EXTRA.subject}> <${EXTRA.predicate}> ${EXTRA.object} } }`))
      .toEqual({ type: 'boolean', value: true });
    await expect(reconcile(target, name)).resolves.toBe('promoted');
    expect(leafCount).toHaveBeenCalled();
    expect(await store.countQuads(vm)).toBe(ROWS.length);
  });

  it('is left alone when the older layout holds all of it', async () => {
    await listMixedMembership();
    await insert(contextGraphDataUri(CG), ROWS.slice(0, 1));
    await insert(contextGraphDataUri(CG, ON_CHAIN_CG.toString()), ROWS.slice(1));
    await seedOldShare(ROWS);
    const leafCount = vi.spyOn(chain, 'leafCount');

    await expect(reconcile(handler())).resolves.toBe('already-confirmed');
    expect(leafCount).not.toHaveBeenCalled();
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(0);
  });

  it.each<[string, Quad[]]>([
    ['more rows', [...ROWS, EXTRA]],
    ['fewer rows', ROWS.slice(1)],
    ['as many but other rows', [...ROWS.slice(1), EXTRA]],
  ])('is still fetched from peers when the share has %s than the chain', async (_name, rows) => {
    await seedOldShare(rows);

    await expect(reconcile(handler())).resolves.toBe('no-swm');
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(0);
    await expect(store.countQuads(CHECKSUM_SHARE)).resolves.toBe(rows.length);

    // A listing without data cannot make a mismatched share complete.
    await listMixedMembership();
    await expect(reconcile(handler())).resolves.toBe('no-swm');
  });

  // `no-swm` lets the pass ask a peer at once. A listed one would count as confirmed with it, and never be visited again.
  const WITHOUT_ANSWER = [['listed in the older layout', 'unverified'], ['not listed', 'no-swm']] as const;

  it.each(WITHOUT_ANSWER)('is visited again when the chain gives no answer (%s)', async (_layout, outcome) => {
    await seedOldShare(ROWS);
    if (outcome === 'unverified') await listMixedMembership();
    vi.spyOn(chain, 'leafCount').mockRejectedValueOnce(new Error('no endpoint answers'));

    await expect(reconcile(handler())).resolves.toBe(outcome);
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(0);
    await expect(reconcile(handler())).resolves.toBe('promoted');
  });

  it.each(WITHOUT_ANSWER)('is visited again when the chain fails just before the copy is stored (%s)', async (_layout, outcome) => {
    await seedOldShare(ROWS);
    if (outcome === 'unverified') await listMixedMembership();
    vi.spyOn(chain, 'latestRoot').mockRejectedValueOnce(new Error('no endpoint answers'));
    const target = handler();

    await expect(reconcile(target)).resolves.toBe(outcome);
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(0);
    await expect(reconcile(target)).resolves.toBe('promoted');
  });

  it.each(WITHOUT_ANSWER)('is visited again when the store fails to read the share (%s)', async (_layout, outcome) => {
    await seedOldShare(ROWS);
    if (outcome === 'unverified') await listMixedMembership();
    const query = store.query.bind(store);
    let fails = true;
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      if (fails && options?.source?.startsWith('agent.finalization.oldShare')) throw new Error('the store gives no answer');
      return query(sparql, options);
    });
    const target = handler();

    await expect(reconcile(target)).resolves.toBe(outcome);
    fails = false;
    await expect(reconcile(target)).resolves.toBe('promoted');
  });

  it('is compared once with a share that does not match, until the share or the root changes', async () => {
    await seedOldShare(ROWS.slice(1));
    const leafCount = vi.spyOn(chain, 'leafCount');
    const query = vi.spyOn(store, 'query');
    const rowReads = () => query.mock.calls.filter(([sparql, options]) =>
      options?.source?.startsWith('agent.finalization.oldShare') && !sparql.startsWith('ASK')).length;
    const target = handler();

    await expect(reconcile(target)).resolves.toBe('no-swm');
    const once = rowReads();
    expect(once).toBeGreaterThan(0);
    await expect(reconcile(target)).resolves.toBe('no-swm');
    expect(rowReads()).toBe(once);
    expect(leafCount).toHaveBeenCalledTimes(1);

    const published = chain.root;
    chain.root = computeFlatKCRootV10([...ROWS, EXTRA], []);
    await expect(reconcile(target)).resolves.toBe('no-swm');
    expect(rowReads()).toBeGreaterThan(once);
    expect(leafCount).toHaveBeenCalledTimes(2);

    chain.root = published;
    await insert(CHECKSUM_SHARE, ROWS.slice(0, 1));
    await expect(reconcile(target)).resolves.toBe('promoted');
  });

  it('is compared again after half a day, as an endpoint can lag behind the root it gave', async () => {
    await seedOldShare(ROWS);
    const leafCount = vi.spyOn(chain, 'leafCount').mockResolvedValueOnce(ROWS.length - 1);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const target = handler();

    await expect(reconcile(target)).resolves.toBe('no-swm');
    clock.mockReturnValue(now + 11 * 60 * 60 * 1_000);
    await expect(reconcile(target)).resolves.toBe('no-swm');
    expect(leafCount).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(now + 12 * 60 * 60 * 1_000);
    await expect(reconcile(target)).resolves.toBe('promoted');
  });

  it('is not stored without a receipt when its Context Graph is private', async () => {
    chain.accessPolicy = 1;
    await seedOldShare(ROWS);

    await expect(reconcile(handler())).resolves.toBe('no-swm');
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(0);
  });
});
