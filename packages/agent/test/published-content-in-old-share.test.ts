import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryLayer,
  contextGraphDataUri,
  contextGraphLayerUri,
  contextGraphMetaUri,
  contextGraphSubGraphUri,
  contextGraphWorkspaceMetaGraphUri,
  createOperationContext,
} from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import { extractV10KCFromStore } from '@origintrail-official/dkg-random-sampling';
import { EXACT_GRAPH_EXPORT_MAX_ROWS, OxigraphStore, StoreResponseTooLargeError, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { TRUST_LEVEL_PREDICATE, LEGACY_TRUST_LEVEL_PREDICATE, WORKSPACE_OWNER_PREDICATE } from '@origintrail-official/dkg-core';
import { reconcileContextGraph } from '../src/chain-reconciler.js';
import { FinalizationHandler } from '../src/finalization-handler.js';
import { createCursorState } from '../src/reconcile-cursor.js';
import { createRetireConfirmedGraphScopedSwmTwinIfOrphaned } from '../src/sync/requester/finalized-swm-twin-reconciliation.js';

/**
 * A share from before shares had a record of their own: an operation that names
 * its entities, and the rows in the asset's shared-memory graph. When the chain
 * has exactly this content, the node stores its published copy from it.
 */

const CG = 'old-shares';
const ON_CHAIN_CG = 42n;
const AUTHOR = ethers.getAddress(`0x${'ab'.repeat(20)}`);
const NUMBER = 187n;
const KA_ID = (BigInt(AUTHOR) << 96n) | NUMBER;
const UAL = `did:dkg:otp:20430/${AUTHOR.toLowerCase()}/${NUMBER}`;
const DKG = 'http://dkg.io/ontology/';
const LOWER_CASE_SHARE = contextGraphLayerUri(CG, MemoryLayer.SharedWorkingMemory, AUTHOR, NUMBER);
const CHECKSUM_SHARE = `did:dkg:context-graph:${CG}/_shared_memory/${AUTHOR}/${NUMBER}`;
const PUBLISHED = contextGraphLayerUri(CG, MemoryLayer.VerifiableMemory, AUTHOR, NUMBER);

const ROWS: Quad[] = ['one', 'two', 'three'].map(name => ({
  subject: `urn:asset:${name}`, predicate: 'urn:predicate:value', object: `"${name}"`, graph: '',
}));
const EXTRA: Quad = { subject: 'urn:asset:one', predicate: 'urn:predicate:value', object: '"an earlier value"', graph: '' };

let store: OxigraphStore;
let chain: {
  accessPolicy: number;
  leafCount: () => Promise<number>;
  versions: bigint;
  root: Uint8Array;
  latestRoot: () => Promise<Uint8Array>;
};

beforeEach(() => {
  store = new OxigraphStore();
  chain = {
    accessPolicy: 0, leafCount: async () => ROWS.length, versions: 1n,
    root: computeFlatKCRootV10(ROWS, []), latestRoot: async () => chain.root,
  };
});
afterEach(() => vi.restoreAllMocks());

function handler(options: ConstructorParameters<typeof FinalizationHandler>[2] = {}): FinalizationHandler {
  return new FinalizationHandler(store, {
    chainId: 'otp:20430',
    getKAContextGraphId: async () => ON_CHAIN_CG,
    getMerkleLeafCount: () => chain.leafCount(),
    getMerkleRootCount: async () => chain.versions,
    getLatestMerkleRoot: () => chain.latestRoot(),
    getLatestMerkleRootAuthor: async () => AUTHOR,
    isContextGraphActiveOnChain: async () => true,
    getContextGraphAccessPolicy: async () => chain.accessPolicy,
  } as unknown as ChainAdapter, options);
}

async function insert(graph: string, rows: readonly Quad[]): Promise<void> {
  await store.insert(rows.map(row => ({ ...row, graph })));
}

/** The rows in the asset's share graph, and the operation that names the entities only. */
async function seedOldShare(rows: readonly Quad[], graph = CHECKSUM_SHARE): Promise<void> {
  await insert(graph, rows);
  await store.insert(rows.map(row => ({
    subject: 'urn:dkg:share:old', predicate: `${DKG}rootEntity`, object: row.subject, graph: contextGraphWorkspaceMetaGraphUri(CG),
  })));
}

/** The older layout's record that the asset is published. */
async function listInOlderLayout(): Promise<void> {
  const graph = contextGraphMetaUri(CG);
  await store.insert([
    { subject: UAL, predicate: `${DKG}status`, object: '"confirmed"', graph: contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) },
    { subject: UAL, predicate: DKG + 'rootEntity', object: ROWS[0]!.subject, graph },
    ...ROWS.slice(1).flatMap(({ subject }) => [
      { subject: subject + ':token', predicate: DKG + 'partOf', object: UAL, graph },
      { subject: subject + ':token', predicate: DKG + 'rootEntity', object: subject, graph },
    ]),
  ]);
}

const asset = { contextGraphId: CG, onChainCgId: ON_CHAIN_CG.toString(), ual: UAL, kaId: KA_ID, batchId: KA_ID };
const classify = (target: FinalizationHandler, subGraphName?: string) =>
  target.classifyChainReconcileLocalCandidate({ ...asset, subGraphName }, createOperationContext('system'));
const reconcile = (target: FinalizationHandler, subGraphName?: string) => target.handleChainReconciledKC({
  ...asset, subGraphName, merkleRoot: chain.root, publisherAddress: AUTHOR, versionBlock: 123,
}, createOperationContext('system'));

describe('a published asset held only as an old share', () => {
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

  async function expectMissing(target: FinalizationHandler, name?: string) {
    await expect(classify(target, name)).resolves.toEqual({ kind: 'none' });
    await expect(reconcile(target, name)).resolves.toBe('no-swm');
  }

  async function expectLegacyCopy(target: FinalizationHandler, name?: string) {
    await expect(classify(target, name)).resolves.toEqual({ kind: 'confirmed-vm', layout: 'legacy' });
    await expect(reconcile(target, name)).resolves.toBe('already-confirmed');
  }

  it('requires a real statement on the direct UAL root, not just bookkeeping', async () => {
    const graph = contextGraphMetaUri(CG);
    const root = ROWS[0]!.subject;
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: root, graph },
      ...[TRUST_LEVEL_PREDICATE, LEGACY_TRUST_LEVEL_PREDICATE, WORKSPACE_OWNER_PREDICATE].map(predicate =>
        ({ subject: root, predicate, object: '"local"', graph: contextGraphDataUri(CG) })),
    ]);
    const target = handler();
    await expectMissing(target);
    await insert(contextGraphDataUri(CG), ROWS.slice(0, 1));
    await expectLegacyCopy(target);
  });

  it.each([UAL, 'urn:token'])('requires entity-only members and accepts dual links from %s', async subject => {
    const graph = contextGraphMetaUri(CG);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      ...(subject === UAL ? [] : [{ subject, predicate: DKG + 'partOf', object: UAL, graph }]),
      { subject, predicate: DKG + 'entity', object: ROWS[0]!.subject, graph },
      { subject, predicate: DKG + 'rootEntity', object: ROWS[0]!.subject, graph },
      { subject, predicate: DKG + 'entity', object: ROWS[1]!.subject, graph },
    ]);
    const target = handler();
    await insert(contextGraphDataUri(CG), ROWS.slice(0, 1));
    await expectMissing(target);
    await insert(contextGraphDataUri(CG), ROWS.slice(1, 2));
    await expectLegacyCopy(target);
  });

  it('requires a named asset in its own subgraph even when other graphs contain every root', async () => {
    await listInOlderLayout();
    await insert(contextGraphDataUri(CG), ROWS);
    await insert(contextGraphDataUri(CG, ON_CHAIN_CG.toString()), ROWS);
    await insert(contextGraphSubGraphUri(CG, 'other'), ROWS);
    const target = handler();
    const name = 'requested';
    await expectMissing(target, name);
    await insert(contextGraphSubGraphUri(CG, name), ROWS);
    await expectLegacyCopy(target, name);
  });

  it.each(['replica', 'author', 'checksummed author'])('resolves a partition-only legacy name for an unhinted %s', async layout => {
    const name = 'requested';
    await listInOlderLayout();
    await store.insert([{ subject: UAL, predicate: DKG + 'subGraphName', object: '"requested"',
      graph: contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) }]);
    await insert(contextGraphDataUri(CG), ROWS);
    await insert(PUBLISHED, ROWS);
    const target = handler();
    await expectMissing(target);
    const vm = contextGraphLayerUri(CG, MemoryLayer.VerifiableMemory, AUTHOR, NUMBER, name);
    const graph = layout === 'replica' ? contextGraphSubGraphUri(CG, name)
      : layout === 'author' ? vm : vm.replace(AUTHOR.toLowerCase(), AUTHOR);
    await insert(graph, ROWS);
    await expectLegacyCopy(target);
  });

  it('defers ambiguous legacy namespaces instead of accepting default data', async () => {
    await listInOlderLayout();
    await insert(contextGraphDataUri(CG), ROWS);
    await store.insert([
      { subject: UAL, predicate: DKG + 'subGraphName', object: '"one"', graph: contextGraphMetaUri(CG) },
      { subject: UAL, predicate: DKG + 'subGraphName', object: '"two"', graph: contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) },
    ]);
    await expect(reconcile(handler())).resolves.toBe('unverified');
  });

  it.each([true, false])('counts only token roots belonging to this UAL (own payload=%s)', async own => {
    const graph = contextGraphMetaUri(CG);
    await store.insert([UAL, UAL + '0'].flatMap((subject, i) => [
      { subject, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: subject + ':token', predicate: DKG + 'partOf', object: subject, graph },
      { subject: subject + ':token', predicate: DKG + 'rootEntity', object: ROWS[i]!.subject, graph },
    ]));
    await insert(contextGraphDataUri(CG), [ROWS[own ? 0 : 1]!]);
    if (own) await expectLegacyCopy(handler());
    else await expectMissing(handler());
  });

  it('uses a legacy name only as a read hint until independent namespace evidence exists', async () => {
    const name = 'requested';
    await listInOlderLayout();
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

  it.each(['token', 'both', 'collapsed'])('verifies a fully private member alongside a public member (%s)', async layout => {
    const graph = contextGraphMetaUri(CG, ON_CHAIN_CG.toString());
    const privateRoot = new Uint8Array(32).fill(17);
    const data = contextGraphDataUri(CG, ON_CHAIN_CG.toString());
    const child = { ...ROWS[0]!, subject: ROWS[0]!.subject + '/.well-known/genid/0', graph: data };
    const pub = { ...ROWS[0]!, object: child.subject, graph: data };
    const priv = { subject: UAL + '/2', predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(privateRoot)}"`, graph };
    chain.root = computeFlatKCRootV10([pub, child], [privateRoot]);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph: contextGraphMetaUri(CG) },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
      pub, child, { ...child, subject: ROWS[0]!.subject + '0/.well-known/genid/0' },
      ...(layout === 'collapsed' ? [] : [
        { subject: UAL + '/1', predicate: DKG + 'partOf', object: UAL, graph },
        { subject: UAL + '/1', predicate: DKG + 'rootEntity', object: pub.subject, graph },
        { subject: UAL + '/2', predicate: DKG + 'partOf', object: UAL, graph },
        { subject: UAL + '/2', predicate: DKG + 'rootEntity', object: ROWS[1]!.subject, graph },
        priv,
      ]),
      ...(layout === 'token' ? [] : [
        { ...priv, subject: UAL },
        ...ROWS.slice(0, 2).map(row => ({ subject: UAL, predicate: DKG + 'entity', object: row.subject, graph })),
      ]),
    ]);
    const target = handler();
    await expectLegacyCopy(target);
    if (layout === 'both') {
      // A UAL-level copy must not hide damage to the token layout.
      await store.delete([priv]);
      await expectMissing(target);
      await store.insert([priv]);
      await expectLegacyCopy(target);
    }
    await store.delete([child]);
    await expectMissing(target);
    const stale = { ...child, object: '"stale"' };
    await store.insert([stale]);
    await expectMissing(target);
    await store.delete([stale]);
    await store.insert([child]);
    await expectLegacyCopy(target);
    await store.delete([pub]);
    await expectMissing(target);
    if (layout === 'collapsed') {
      await store.insert([pub]);
      // A single unpaired commitment cannot explain two absent subjects.
      await store.insert([{ subject: UAL, predicate: DKG + 'entity', object: ROWS[2]!.subject, graph }]);
      await expectMissing(target);
    }
  });

  it('retains a full page of public data beside private metadata and detects a lost row', async () => {
    const graph = contextGraphMetaUri(CG);
    const privateRoot = new Uint8Array(32).fill(29);
    const data = contextGraphDataUri(CG);
    const rows = Array.from({ length: EXACT_GRAPH_EXPORT_MAX_ROWS }, (_, i) =>
      ({ ...ROWS[0]!, graph: data, object: `"v${i}"` }));
    chain.root = computeFlatKCRootV10(rows, [privateRoot]);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: ROWS[0]!.subject, graph },
      { subject: UAL + '/2', predicate: DKG + 'partOf', object: UAL, graph },
      { subject: UAL + '/2', predicate: DKG + 'rootEntity', object: ROWS[1]!.subject, graph },
      { subject: UAL + '/2', predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(privateRoot)}"`, graph },
      ...rows,
    ]);
    const target = handler();
    await expect(reconcile(target)).resolves.toBe('already-confirmed');
    await store.delete([rows[0]!]);
    await expect(reconcile(target)).resolves.toBe('no-swm');
  }, 30_000);

  it.each([1, 2])('requires every token association for %i private members with one commitment', async count => {
    const graph = contextGraphMetaUri(CG);
    const root = new Uint8Array(32).fill(12);
    chain.root = computeFlatKCRootV10([], [root]);
    const commitment = (subject: string) => ({
      subject, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(root)}"`, graph,
    });
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
      commitment(UAL),
      ...ROWS.slice(0, count).flatMap(({ subject: member }, i) => {
        const subject = UAL + '/' + (i + 1);
        return [
          { subject, predicate: DKG + 'partOf', object: UAL, graph },
          { subject, predicate: DKG + 'rootEntity', object: member, graph },
          commitment(subject),
        ];
      }),
    ]);
    const target = handler();
    await expectLegacyCopy(target);
    for (let i = 1; i <= count; i++) {
      const link = commitment(UAL + '/' + i);
      await store.delete([link]);
      await expectMissing(target);
      await store.insert([link]);
      await expectLegacyCopy(target);
    }
  });

  it('rejects only the extra row of an otherwise verifiable private snapshot', async () => {
    const graph = contextGraphMetaUri(CG);
    const privateRoot = new Uint8Array(32).fill(11);
    const priv = `"${ethers.hexlify(privateRoot)}"`;
    const capacity = 2 * EXACT_GRAPH_EXPORT_MAX_ROWS;
    const rows = Array.from({ length: capacity - 4 }, (_, i) =>
      ({ ...ROWS[0]!, object: `"v${i}"` }));
    chain.root = computeFlatKCRootV10(rows, [privateRoot]);
    const paired = ROWS[1]!.subject;
    const stored = `"${ethers.hexlify(chain.root)}"`;
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: paired, graph },
      { subject: UAL, predicate: DKG + 'privateMerkleRoot', object: priv, graph },
    ]);
    const bindings: Record<string, string>[] = [
      ...rows.map(q => ({ root: q.subject, p: q.predicate, o: q.object })),
      { root: paired }, { paired, priv }, { stored }, { tokenLayout: "1" },
    ];
    const query = store.query.bind(store);
    let responseTooLarge = false;
    const limits: number[] = [];
    vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
      if (opts?.source !== 'agent.finalization.legacyPrivateMembers') return query(sparql, opts);
      limits.push(Number(/LIMIT (\d+)\s*$/.exec(sparql)?.[1]));
      if (responseTooLarge) throw new StoreResponseTooLargeError(1024, 1025);
      return { type: 'bindings', bindings };
    });
    const target = handler();
    expect(bindings).toHaveLength(capacity);
    await expectLegacyCopy(target);
    // A UAL-level copy of the token commitment contributes no new data.
    bindings.push({ priv });
    await expectMissing(target);
    bindings.pop();
    responseTooLarge = true;
    await expectMissing(target);
    expect(limits).toEqual(Array(6).fill(capacity + 1));
  }, 60_000);

  it('defers conflicting local anchors to the supplied chain root', async () => {
    const graph = contextGraphMetaUri(CG);
    const privateRoot = new Uint8Array(32).fill(31);
    chain.root = computeFlatKCRootV10([], [privateRoot]);
    const other = computeFlatKCRootV10([ROWS[0]!], [privateRoot]);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: ROWS[0]!.subject, graph },
      { subject: UAL, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(privateRoot)}"`, graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(other)}"`, graph },
      { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`,
        graph: contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) },
    ]);
    const target = handler();
    await expect(classify(target)).resolves.toEqual({ kind: 'present' });
    await expect(reconcile(target)).resolves.toBe('already-confirmed');
    chain.root = other;
    await expect(reconcile(target)).resolves.toBe('no-swm');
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

  it('accepts a collapsed private-only asset only when its entire commitment verifies', async () => {
    const graph = contextGraphMetaUri(CG);
    const privateRoot = new Uint8Array(32).fill(29);
    chain.root = computeFlatKCRootV10([], [privateRoot]);
    const commitment = (root: Uint8Array) => ({
      subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(root).slice(2)}"`, graph,
    });
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'rootEntity', object: ROWS[0]!.subject, graph },
      { subject: UAL, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(privateRoot).slice(2)}"`, graph },
      commitment(chain.root),
    ]);
    const target = handler();
    await expectLegacyCopy(target);
    const previous = chain.root;
    chain.root = computeFlatKCRootV10([ROWS[0]!], [privateRoot]);
    await expect(reconcile(target)).resolves.toBe('no-swm');
    await store.delete([commitment(previous)]);
    await store.insert([commitment(chain.root)]);
    await expectMissing(target);
  });

  it('checks only the requested asset when two UALs share metadata and data graphs', async () => {
    const graph = contextGraphMetaUri(CG);
    const other = UAL + '0';
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: UAL, predicate: DKG + 'entity', object: ROWS[0]!.subject, graph },
      { subject: other, predicate: DKG + 'status', object: '"confirmed"', graph },
      { subject: other, predicate: DKG + 'entity', object: ROWS[1]!.subject, graph },
      { subject: other, predicate: DKG + 'entity', object: ROWS[2]!.subject, graph },
    ]);
    await insert(contextGraphDataUri(CG), ROWS.slice(1, 2));
    const target = handler();
    await expectMissing(target);
    await insert(contextGraphDataUri(CG), ROWS.slice(0, 1));
    await expectLegacyCopy(target);
  });

  it('does not settle a mixed layout on token roots alone', async () => {
    await listInOlderLayout();
    await insert(contextGraphDataUri(CG), ROWS.slice(1));
    await expect(classify(handler())).resolves.toEqual({ kind: 'none' });
    await expect(reconcile(handler())).resolves.toBe('no-swm');
  });

  it.each([true, false])('checks all 1,025 roots and still tries a matching share (complete=%s)', async complete => {
    const rows = Array.from({ length: 1_025 }, (_, i) => ({ ...ROWS[0]!, subject: 'urn:entity:' + String(i).padStart(4, '0') }));
    const graph = contextGraphMetaUri(CG);
    await store.insert([
      { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph },
      ...rows.map(row => ({ subject: UAL, predicate: DKG + 'rootEntity', object: row.subject, graph })),
    ]);
    await insert(contextGraphDataUri(CG), complete ? rows : rows.slice(0, -1));
    const target = handler();
    if (complete) {
      await expect(classify(target)).resolves.toEqual({ kind: 'confirmed-vm', layout: 'legacy' });
      await expect(reconcile(target)).resolves.toBe('already-confirmed');
    } else {
      await expect(classify(target)).resolves.toEqual({ kind: 'none' });
      chain.leafCount = async () => rows.length;
      chain.root = computeFlatKCRootV10(rows, []);
      await seedOldShare(rows);
      await expect(reconcile(target)).resolves.toBe('promoted');
    }
  });

  it('requests missing legacy data without a share and settles only after every root arrives', async () => {
    await listInOlderLayout();
    const target = handler();
    await insert(contextGraphDataUri(CG), [{ ...EXTRA, subject: 'urn:other' }]);
    await expectMissing(target);
    await insert(contextGraphDataUri(CG), ROWS.slice(0, 1));
    await expect(classify(target)).resolves.toEqual({ kind: 'none' });
    await insert(contextGraphDataUri(CG, ON_CHAIN_CG.toString()), ROWS.slice(1));
    await expectLegacyCopy(target);
  });

  it.each(['classify', 'reconcile'])('does not settle after losing the last link during %s', async operation => {
    const graph = contextGraphMetaUri(CG);
    const link = { subject: UAL, predicate: DKG + 'entity', object: ROWS[0]!.subject, graph };
    await store.insert([{ subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph }, link]);
    await insert(contextGraphDataUri(CG), ROWS);
    const query = store.query.bind(store);
    let removed = false;
    vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
      if (!removed && opts?.source === 'agent.finalization.legacyPresence') {
        removed = true;
        await store.delete([link]);
      }
      return query(sparql, opts);
    });
    if (operation === 'classify') await expect(classify(handler())).resolves.toEqual({ kind: 'none' });
    else await expect(reconcile(handler())).resolves.toBe('no-swm');
    expect(removed).toBe(true);
  });

  it.each(['classify', 'reconcile'])('uses membership and data from one snapshot during %s', async operation => {
    const meta = contextGraphMetaUri(CG);
    const data = contextGraphDataUri(CG);
    const copy = (row: Quad) => `
      GRAPH <${meta}> { <${UAL}> <${DKG}entity> <${row.subject}> }
      GRAPH <${data}> { <${row.subject}> <${row.predicate}> ${row.object} }`;
    await store.insert([{ subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph: meta }]);
    await store.update(`INSERT DATA { ${copy(ROWS[0]!)} }`);
    const query = store.query.bind(store);
    let replaced = false;
    vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
      const result = await query(sparql, opts);
      if (!replaced && sparql.includes(UAL) && sparql.includes(DKG + 'rootEntity')) {
        replaced = true;
        // Replace membership and payload together. A second read of the old
        // root would now see no data, even though both copies are complete.
        await store.update(`DELETE { ${copy(ROWS[0]!)} } INSERT { ${copy(ROWS[1]!)} } WHERE {}`);
      }
      return result;
    });
    const target = handler();
    for (let visit = 0; visit < 2; visit++) {
      if (operation === 'classify') await expect(classify(target)).resolves.toEqual({ kind: 'confirmed-vm', layout: 'legacy' });
      else await expect(reconcile(target)).resolves.toBe('already-confirmed');
      expect(replaced).toBe(true);
    }
    expect(await query(`ASK { ${copy(ROWS[0]!)} }`)).toEqual({ type: 'boolean', value: false });
    expect(await query(`ASK { ${copy(ROWS[1]!)} }`)).toEqual({ type: 'boolean', value: true });
  });

  it.each(['before', 'member', 'marker', 'namespace'])(
    'rechecks a private member and its routing evidence in the last snapshot (%s)', async change => {
      const graph = contextGraphMetaUri(CG);
      const marker = { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph };
      const label = { subject: UAL, predicate: DKG + 'subGraphName', object: '"other"', graph };
      const member = UAL + '/2';
      const privateRoot = new Uint8Array(32).fill(23);
      const priv = { subject: member, predicate: DKG + 'privateMerkleRoot', object: `"${ethers.hexlify(privateRoot)}"`, graph };
      const linked = { subject: member, predicate: DKG + 'entity', object: ROWS[1]!.subject, graph };
      const pub = { ...ROWS[0]!, graph: contextGraphDataUri(CG) };
      chain.root = computeFlatKCRootV10([pub], [privateRoot]);
      await store.insert([
        pub, marker, linked, priv, { ...priv, subject: UAL },
        { subject: UAL, predicate: DKG + 'merkleRoot', object: `"${ethers.hexlify(chain.root)}"`, graph },
        { subject: UAL, predicate: DKG + 'rootEntity', object: pub.subject, graph },
        { subject: member, predicate: DKG + 'partOf', object: UAL, graph },
      ]);
      const target = handler();
      await expectLegacyCopy(target);
      if (change === 'before') {
        await store.delete([linked]);
        await expectMissing(target);
        return;
      }
      const query = store.query.bind(store);
      let changed = false;
      vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
        if (!changed && opts?.source === 'agent.finalization.legacyPrivateMembers') {
          changed = true;
          if (change === 'namespace') await store.insert([label]);
          else await store.delete([change === 'marker' ? marker : linked]);
        }
        return query(sparql, opts);
      });
      await expect(classify(target)).resolves.toEqual({ kind: change === 'member' ? 'none' : 'present' });
      expect(changed).toBe(true);
      await store.delete([label]);
      await store.insert([marker, linked]);
      changed = false;
      await expect(reconcile(target)).resolves.toBe(change === 'member' ? 'no-swm' : 'unverified');
      expect(changed).toBe(true);
    },
  );

  it.each(['marker', 'renamed', 'added', 'removed', 'ambiguous'])(
    'defers if the marker or inferred namespace changes before the final read (%s)', async change => {
      const graph = contextGraphMetaUri(CG);
      const label = { subject: UAL, predicate: DKG + 'subGraphName', object: '"original"', graph };
      const marker = { subject: UAL, predicate: DKG + 'status', object: '"confirmed"', graph: contextGraphMetaUri(CG, ON_CHAIN_CG.toString()) };
      await listInOlderLayout();
      if (change !== 'added') await store.insert([label]);
      await insert(contextGraphSubGraphUri(CG, 'original'), ROWS);
      await insert(contextGraphDataUri(CG), ROWS);
      const query = store.query.bind(store);
      let changed = false;
      vi.spyOn(store, 'query').mockImplementation(async (sparql, opts) => {
        if (!changed && opts?.source === 'agent.finalization.legacyPresence') {
          changed = true;
          if (change === 'marker') await store.delete([marker]);
          if (change === 'removed' || change === 'renamed') await store.delete([label]);
          if (change !== 'marker' && change !== 'removed') await store.insert([{ ...label, object: '"other"' }]);
        }
        return query(sparql, opts);
      });
      const target = handler();
      await expect(classify(target)).resolves.toEqual({ kind: 'present' });
      expect(changed).toBe(true);
      // Reinstate the original snapshot and make the same change during reconciliation.
      await store.delete([{ ...label, object: '"other"' }]);
      await store.insert(change === 'added' ? [marker] : [marker, label]);
      changed = false;
      await expect(reconcile(target)).resolves.toBe('unverified');
      expect(changed).toBe(true);
    },
  );

  it.each(['agent.finalization.alreadyConfirmed', 'agent.finalization.legacyNamespace', 'agent.finalization.legacyPresence'])(
    'defers an inconclusive %s read without settling the ordinal', async source => {
      await listInOlderLayout();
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

  it('gets its published copy although the older layout lists it, when the data is not there', async () => {
    await listInOlderLayout();
    await insert(contextGraphDataUri(CG, ON_CHAIN_CG.toString()), ROWS.slice(1));
    await seedOldShare(ROWS);

    await expect(classify(handler())).resolves.toEqual({ kind: 'present' });
    await expect(reconcile(handler())).resolves.toBe('promoted');
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(ROWS.length);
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
    await expect(reconcile(target)).resolves.toBe('already-confirmed');
  });

  it('never promotes either share on the strength of an inferred replica name', async () => {
    const name = 'requested';
    const replica = contextGraphSubGraphUri(CG, name);
    const namedVm = contextGraphLayerUri(CG, MemoryLayer.VerifiableMemory, AUTHOR, NUMBER, name);
    await listInOlderLayout();
    await store.insert([{ subject: UAL, predicate: DKG + 'subGraphName', object: '"requested"', graph: contextGraphMetaUri(CG) }]);
    await insert(replica, ROWS);
    await seedOldShare(ROWS, LOWER_CASE_SHARE);
    await seedOldShare(ROWS, contextGraphLayerUri(CG, MemoryLayer.SharedWorkingMemory, AUTHOR, NUMBER, name));
    const leafCount = vi.spyOn(chain, 'leafCount');
    const target = handler();
    await expect(reconcile(target)).resolves.toBe('already-confirmed');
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
    await listInOlderLayout();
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
    await listInOlderLayout();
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
    await listInOlderLayout();
    await expect(reconcile(handler())).resolves.toBe('no-swm');
  });

  it('waits for the next pass when the chain gives no answer, listed or not', async () => {
    await seedOldShare(ROWS);
    await listInOlderLayout();
    vi.spyOn(chain, 'leafCount').mockRejectedValueOnce(new Error('no endpoint answers'));

    await expect(reconcile(handler())).resolves.toBe('unverified');
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(0);
    await expect(reconcile(handler())).resolves.toBe('promoted');
  });

  it.each(['listed', 'not listed'])('waits for the next pass when the chain fails just before the copy is stored (%s)', async (layout) => {
    await seedOldShare(ROWS);
    if (layout === 'listed') await listInOlderLayout();
    vi.spyOn(chain, 'latestRoot').mockRejectedValueOnce(new Error('no endpoint answers'));
    const target = handler();

    await expect(reconcile(target)).resolves.toBe('unverified');
    await expect(store.countQuads(PUBLISHED)).resolves.toBe(0);
    await expect(reconcile(target)).resolves.toBe('promoted');
  });

  it('waits for the next pass when the store fails to read the share', async () => {
    await seedOldShare(ROWS);
    const query = store.query.bind(store);
    let fails = true;
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      if (fails && options?.source?.startsWith('agent.finalization.oldShare')) throw new Error('the store gives no answer');
      return query(sparql, options);
    });
    const target = handler();

    await expect(reconcile(target)).resolves.toBe('unverified');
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
