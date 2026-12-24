/**
 * The linked read of root-based KAs: it must return what the full read
 * returns, ask the store only for subjects it names, and never decide a
 * challenge on its own when it does not give the committed leaves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChainAdapter, NodeChallenge } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  contextGraphDataUri,
  contextGraphLayerUri,
  contextGraphMetaUri,
  contextGraphSubGraphUri,
  hashTripleV10,
  structuredKARootV10,
  tripleContentV10,
} from '@origintrail-official/dkg-core';
import { skolemizeByEntity } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  RandomSamplingProver,
  createRandomSamplingRepairOperation,
  extractV10KCFromStore,
  type KCExtractionResult,
  type RandomSamplingProverDeps,
} from '../src/index.js';

const DKG = 'http://dkg.io/ontology/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const CG_ID = 11n;
const KA_ID = (0xabcn << 96n) | 7n;
const CG_NAME = 'linked-read';
const UAL = 'did:dkg:hardhat:31337/0x0000000000000000000000000000000000000abc/7';
const META = contextGraphMetaUri(CG_NAME, CG_ID.toString());
const DATA = contextGraphDataUri(CG_NAME, CG_ID.toString());
const ROOT = 'urn:asset:1';
const genid = (root: string, label: string) => `${root}/.well-known/genid/${label}`;

type Triple = [subject: string, predicate: string, object: string];
const quads = (graph: string, triples: Triple[]): Quad[] =>
  triples.map(([subject, predicate, object]) => ({ subject, predicate, object, graph }));

let store: OxigraphStore;
let sent: string[];
let storeRefusesFullReads: boolean;

beforeEach(() => {
  store = new OxigraphStore();
  const query = store.query.bind(store);
  sent = [];
  storeRefusesFullReads = false;
  vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
    sent.push(sparql);
    if (storeRefusesFullReads && sparql.includes('STRSTARTS')) throw new Error('store deadline passed');
    return query(sparql, options);
  });
});
afterEach(() => store.close());

async function seedMeta(roots: string[], subGraphName?: string): Promise<void> {
  await store.insert([
    ...quads('did:dkg:context-graph:ontology', [
      [`did:dkg:context-graph:${CG_NAME}`, 'https://dkg.network/ontology#ContextGraphOnChainId', `"${CG_ID}"`],
    ]),
    ...quads(META, [
      [UAL, `${DKG}batchId`, `"${KA_ID}"^^<${XSD}integer>`],
      // One row per root, so that the extractor reads the roots in this order.
      ...roots.flatMap((root, i): Triple[] => [
        [`${UAL}/${i + 1}`, `${DKG}partOf`, UAL],
        [`${UAL}/${i + 1}`, `${DKG}rootEntity`, root],
      ]),
      ...(subGraphName ? [[UAL, `${DKG}subGraphName`, `"${subGraphName}"`] satisfies Triple] : []),
    ]),
  ]);
}

/** The reads of the graphs that hold asset content, by the graph they name. */
const contentReads = () => sent
  .filter((sparql) => sparql.startsWith('CONSTRUCT'))
  .map((sparql) => ({
    graph: /GRAPH <([^>]+)>/.exec(sparql)![1],
    subjects: /VALUES \?s \{ ([^}]*) \}/.exec(sparql)?.[1].split(' ').map((iri) => iri.slice(1, -1)),
  }));
const fullReads = () => contentReads().filter((read) => read.subjects === undefined);

const read = (mode: 'full' | 'linked') =>
  extractV10KCFromStore(store, CG_ID, KA_ID, undefined, undefined, mode);
const contents = (result: KCExtractionResult) =>
  result.triples.map((t) => new TextDecoder().decode(tripleContentV10(t.subject, t.predicate, t.object))).sort();

describe('linked root read', () => {
  it('returns what the full read returns for nested blank nodes, several roots and look-alike names', async () => {
    // As published: `urn:asset:1` is also the start of `urn:asset:10`.
    const published = [...skolemizeByEntity(quads(DATA, [
      [ROOT, 'urn:p:name', '"line\\nbreak \\"quoted\\" back\\\\slash \\u00e9"'],
      [ROOT, 'urn:p:part', '_:part'],
      ['_:part', 'urn:p:name', '"part"@en'],
      ['_:part', 'urn:p:part', '_:inner'],
      ['_:inner', 'urn:p:name', '"tab\\tinside"'],
      ['_:inner', 'urn:p:back', '_:part'],
      [ROOT, 'urn:p:near', 'urn:asset:10'],
      ['urn:asset:10', 'urn:p:part', '_:other'],
      ['_:other', 'urn:p:near', ROOT],
      ['urn:asset:2', 'urn:p:size', `"5"^^<${XSD}integer>`],
    ])).values()].flat();
    expect(published.map((quad) => quad.subject)).toContain(genid(ROOT, 'inner'));
    await store.insert(published);
    await store.insert(quads(DATA, [
      // Not part of the asset: the same graph holds other assets.
      ['urn:asset:3', 'urn:p:part', genid('urn:asset:3', 'part')],
      [genid('urn:asset:3', 'part'), 'urn:p:name', '"other"'],
      [ROOT, `${DKG}trustLevel`, '"SelfAttested"'],
    ]));
    await seedMeta([ROOT, 'urn:asset:10', 'urn:asset:2']);

    const linked = await read('linked');
    expect(fullReads()).toEqual([]);
    expect(contentReads().map((r) => [r.graph, r.subjects])).toEqual([
      [DATA, [ROOT]],
      [DATA, [genid(ROOT, 'part')]],
      [DATA, [genid(ROOT, 'inner')]],
      [DATA, ['urn:asset:10']],
      [DATA, [genid('urn:asset:10', 'other')]],
      [DATA, ['urn:asset:2']],
    ]);

    const full = await read('full');
    expect(fullReads()).toHaveLength(3);
    expect(contents(linked)).toEqual(contents(full));
    expect(linked.triples).toHaveLength(published.length);
  });

  it('asks for many skolem nodes in bounded batches, each node once', async () => {
    const nodes = Array.from({ length: 450 }, (_, i) => genid(ROOT, `n${i}`));
    await seedMeta([ROOT]);
    await store.insert(quads(DATA, nodes.flatMap((node, i): Triple[] => [
      [ROOT, 'urn:p:part', node],
      [node, 'urn:p:index', `"${i}"`],
      [node, 'urn:p:next', nodes[(i + 1) % nodes.length]],
    ])));

    const linked = await read('linked');
    expect(contentReads().map((r) => r.subjects?.length)).toEqual([1, 200, 200, 50]);
    expect(linked.triples).toHaveLength(3 * nodes.length);
  });

  it('goes on to the sub-graph sources, in order, for a root the first graph does not hold', async () => {
    const vmGraph = contextGraphLayerUri(CG_NAME, MemoryLayer.VerifiableMemory, `0x${'abc'.padStart(40, '0')}`, 7n, 'sub');
    const subGraph = contextGraphSubGraphUri(CG_NAME, 'sub');
    await seedMeta([ROOT, 'urn:asset:2'], 'sub');
    await store.insert([
      ...quads(DATA, [[ROOT, 'urn:p:name', '"here"']]),
      ...quads(subGraph, [
        ['urn:asset:2', 'urn:p:part', genid('urn:asset:2', 'x')],
        [genid('urn:asset:2', 'x'), 'urn:p:name', '"there"'],
      ]),
    ]);

    const linked = await read('linked');
    expect(contentReads()).toEqual([
      { graph: DATA, subjects: [ROOT] },
      { graph: DATA, subjects: ['urn:asset:2'] },
      { graph: vmGraph, subjects: ['urn:asset:2'] },
      { graph: subGraph, subjects: ['urn:asset:2'] },
      { graph: subGraph, subjects: [genid('urn:asset:2', 'x')] },
    ]);
    expect(linked.subGraphName).toBe('sub');
    expect(contents(linked)).toEqual(contents(await read('full')));
  });

  it('does not put a stored name that is not a safe IRI into a query', async () => {
    await seedMeta([ROOT]);
    await store.insert(quads(DATA, [[ROOT, 'urn:p:name', '"root"']]));
    const unsafe = genid(ROOT, 'a> } DROP ALL #');
    const query = vi.mocked(store.query).getMockImplementation()!;
    vi.mocked(store.query).mockImplementation(async (sparql, options) => {
      const result = await query(sparql, options);
      if (result.type === 'quads') result.quads.push(...quads('', [[ROOT, 'urn:p:part', unsafe]]));
      return result;
    });

    expect((await read('linked')).triples).toHaveLength(2);
    expect(contentReads().map((r) => r.subjects)).toEqual([[ROOT]]);
  });

  it('reads in full unless the caller asks for the linked read', async () => {
    await seedMeta([ROOT]);
    await store.insert(quads(DATA, [
      [ROOT, 'urn:p:name', '"root"'],
      [genid(ROOT, 'alone'), 'urn:p:name', '"nothing points here"'],
    ]));
    expect((await extractV10KCFromStore(store, CG_ID, KA_ID)).triples).toHaveLength(2);
    expect((await read('linked')).triples).toHaveLength(1);
  });
});

describe('RandomSamplingProver with the linked root read', () => {
  const makeProver = (
    committed: Triple[],
    deps: Partial<RandomSamplingProverDeps> = {},
  ) => {
    const { root, leafCount } = structuredKARootV10(committed.map((t) => hashTripleV10(...t)), []);
    const state = { periodStart: 1000n };
    const challenge = (): NodeChallenge => ({
      knowledgeAssetId: KA_ID,
      chunkId: 0n,
      knowledgeAssetStorageContract: '0x0',
      epoch: 1n,
      activeProofPeriodStartBlock: state.periodStart,
      proofingPeriodDurationInBlocks: 50n,
      solved: false,
      isCurated: false,
      challengeRoot: root,
      challengeLeafCount: BigInt(leafCount),
    });
    const submitProof = vi.fn(async () => ({ hash: '0xproof', blockNumber: 1001, success: true }));
    const chain = {
      chainType: 'evm',
      chainId: '31337',
      getActiveProofPeriodStatus: async () => ({ activeProofPeriodStartBlock: state.periodStart, isValid: true }),
      getNodeChallenge: async () => challenge(),
      createChallenge: async () => { throw new Error('the current challenge is still open'); },
      getKAContextGraphId: async () => CG_ID,
      submitProof,
    } as unknown as ChainAdapter;
    return { state, submitProof, prover: new RandomSamplingProver({ chain, store, identityId: 42n, ...deps }) };
  };

  it('proves an asset without a query that reads the whole graph', async () => {
    const asset: Triple[] = [
      [ROOT, 'urn:p:part', genid(ROOT, 'a')],
      [genid(ROOT, 'a'), 'urn:p:name', '"a"'],
    ];
    await seedMeta([ROOT]);
    await store.insert(quads(DATA, asset));
    const { prover } = makeProver(asset);

    await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted' });
    expect(contentReads().map((r) => r.subjects)).toEqual([[ROOT], [genid(ROOT, 'a')]]);
    await prover.close();
  });

  it.each<{ shape: string; asset: Triple[] }>([
    {
      shape: 'a skolem node nothing points to',
      asset: [[ROOT, 'urn:p:name', '"root"'], [genid(ROOT, 'alone'), 'urn:p:name', '"alone"']],
    },
    {
      shape: 'a root without statements of its own',
      asset: [[genid(ROOT, 'alone'), 'urn:p:name', '"alone"']],
    },
    {
      shape: 'a blank-node chain longer than the linked read follows',
      asset: [
        [ROOT, 'urn:p:next', genid(ROOT, 'n0')],
        ...Array.from({ length: 1_005 }, (_, i): Triple => [genid(ROOT, `n${i}`), 'urn:p:next', genid(ROOT, `n${i + 1}`)]),
      ],
    },
  ])('reads in full once and proves an asset with $shape', async ({ asset }) => {
    await seedMeta([ROOT]);
    await store.insert(quads(DATA, asset));
    const { prover, submitProof } = makeProver(asset);
    submitProof.mockRejectedValueOnce(new Error('transient submit failure'));

    await expect(prover.tick()).rejects.toThrow('transient submit failure');
    expect(fullReads()).toHaveLength(1);
    // A second submit in the same period may read in full again: that read helped.
    await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted' });
    expect(fullReads()).toHaveLength(2);
    await prover.close();
  });

  it('reads in full once per challenge for an asset whose statements are not here', async () => {
    const asset: Triple[] = [[ROOT, 'urn:p:name', '"late"']];
    await seedMeta([ROOT]);
    const { prover, state, submitProof } = makeProver(asset);

    for (let tick = 0; tick < 3; tick += 1) {
      await expect(prover.tick()).resolves.toMatchObject({ kind: 'kc-not-synced' });
    }
    expect(fullReads()).toHaveLength(1);

    state.periodStart = 1050n;
    await expect(prover.tick()).resolves.toMatchObject({ kind: 'kc-not-synced' });
    expect(fullReads()).toHaveLength(2);
    expect(submitProof).not.toHaveBeenCalled();

    // Statements that arrive within the period are still found and proven.
    await store.insert(quads(DATA, asset));
    await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted' });
    expect(fullReads()).toHaveLength(2);
    await prover.close();
  });

  it('does not repeat a full read the store could not answer, and lets the repair run', async () => {
    const asset: Triple[] = [[ROOT, 'urn:p:name', '"repaired"']];
    await seedMeta([ROOT]);
    storeRefusesFullReads = true;
    const repairMissingKnowledgeAsset = vi.fn(() => createRandomSamplingRepairOperation(async () => ({
      contents: asset.map((t) => tripleContentV10(...t)),
      privateRoots: [],
    })));
    const { prover } = makeProver(asset, { repairMissingKnowledgeAsset });

    await expect(prover.tick()).rejects.toThrow('store deadline passed');
    expect(repairMissingKnowledgeAsset).not.toHaveBeenCalled();
    await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted' });
    expect(repairMissingKnowledgeAsset).toHaveBeenCalledOnce();
    await prover.close();
  });

  it('does not read a graph-scoped asset twice: that read is always complete', async () => {
    const labelMeta = contextGraphMetaUri(CG_NAME);
    const vmGraph = contextGraphLayerUri(CG_NAME, MemoryLayer.VerifiableMemory, `0x${'abc'.padStart(40, '0')}`, 7n);
    const integer = (value: bigint | number) => `"${value}"^^<${XSD}integer>`;
    await seedMeta([ROOT]);
    await store.insert([
      ...quads(labelMeta, [
        [UAL, `${DKG}batchId`, integer(KA_ID)],
        [UAL, `${DKG}contentScopeVersion`, integer(GRAPH_KA_CONTENT_SCOPE_VERSION)],
        [UAL, `${DKG}assertionVersion`, integer(1)],
        [UAL, `${DKG}publicTripleCount`, integer(1)],
        [UAL, `${DKG}privateTripleCount`, integer(0)],
        [UAL, `${DKG}status`, '"confirmed"'],
        [UAL, `${DKG}assertionGraph`, vmGraph],
      ]),
      ...quads(vmGraph, [[ROOT, 'urn:p:name', '"changed"']]),
    ]);
    const { prover } = makeProver([[ROOT, 'urn:p:name', '"committed"']]);

    await expect(prover.tick()).resolves.toMatchObject({ kind: 'data-corrupted' });
    expect(contentReads().map((r) => r.graph)).toEqual([vmGraph]);
    await prover.close();
  });

  it('never submits a proof when neither read gives the committed leaves', async () => {
    await seedMeta([ROOT]);
    await store.insert(quads(DATA, [[ROOT, 'urn:p:name', '"changed"']]));
    const { prover, submitProof } = makeProver([[ROOT, 'urn:p:name', '"committed"']]);

    await expect(prover.tick()).resolves.toMatchObject({ kind: 'data-corrupted', reason: 'root-mismatch' });
    expect(fullReads()).toHaveLength(1);
    expect(submitProof).not.toHaveBeenCalled();
    await prover.close();
  });
});
