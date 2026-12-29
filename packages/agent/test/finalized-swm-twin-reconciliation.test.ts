import { fixtureRoot } from './verified-asset-root-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  computeFlatKCRootV10,
  generateKnowledgeAssetShareMetadata,
  rowsForEveryStore,
  swmKaWriteLockKey,
  withKeyedLocks,
  workspacePublicQuadsDigest,
} from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import {
  reconcileFinalizedSwmTwin,
  reconcileFinalizedSwmTwinFromCommitment,
  reconcileFinalizedSwmTwinFromCatalogProjection,
  reconcileFinalizedSwmTwinFromDescriptor,
  type FinalizedSwmTwinRetirement,
} from '../src/sync/requester/finalized-swm-twin-reconciliation.js';
import { commitmentFromVmAsset } from '../src/sync/requester/finalized-vm-asset-commitment.js';
import { parseGraphScopedSwmRecoveryDescriptors } from '../src/sync/graph-scoped-swm-recovery.js';
import type { VerifiedGraphScopedAsset } from '../src/sync/requester/graph-scoped-materialization.js';
import { digestInOrderOf, languageDependentRows, useSystemLanguage } from '../../../scripts/testing/system-language.js';
import { asBlazegraphAnswers, BlazegraphTextStore, ROWS_WITH_LETTERS } from './_helpers/blazegraph-text-store.js';
import { openLaneStore } from './_helpers/lane-store.js';

const CG = 'durable-vm-swm-twin';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const UAL = `did:dkg:base:8453/${AUTHOR}/17`;
const DKG = 'http://dkg.io/ontology/';
const XSD_INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';
const OPERATION_ID = 'op-finalized-twin';

function fixture(
  subGraphName?: string,
  privateCommitment?: Readonly<{ tripleCount: number; merkleRoot: string }>,
  rows?: readonly Quad[],
): Readonly<{
  asset: VerifiedGraphScopedAsset;
  swmGraph: string;
  swmMetaGraph: string;
  headSubject: string;
  payload: Quad[];
  subGraphName?: string;
  privateTripleCount: number;
  privateMerkleRoot?: string;
}> {
  const scope = createGraphKnowledgeAssetScope(UAL, 3);
  const vmGraph = knowledgeAssetLayerGraphUri(
    CG,
    MemoryLayer.VerifiableMemory,
    scope,
    subGraphName,
  );
  const swmGraph = knowledgeAssetLayerGraphUri(
    CG,
    MemoryLayer.SharedWorkingMemory,
    scope,
    subGraphName,
  );
  const payload: Quad[] = rows?.map((row) => ({ ...row, graph: vmGraph })) ?? [
    { subject: 'urn:asset', predicate: 'urn:value', object: '"finalized"', graph: vmGraph },
    { subject: 'urn:asset', predicate: 'urn:version', object: '"3"', graph: vmGraph },
  ];
  const privateTripleCount = privateCommitment?.tripleCount ?? 0;
  const privateMerkleRoot = privateCommitment?.merkleRoot;
  const merkleRoot = ethers.hexlify(computeFlatKCRootV10(
    payload.map((quad) => ({ ...quad, graph: '' })),
    privateMerkleRoot === undefined ? [] : [ethers.getBytes(privateMerkleRoot)],
  ));
  const metaGraph = `did:dkg:context-graph:${CG}/_meta`;
  const metadataQuads: Quad[] = [
    { subject: UAL, predicate: `${DKG}contentScopeVersion`, object: `"${GRAPH_KA_CONTENT_SCOPE_VERSION}"`, graph: metaGraph },
    { subject: UAL, predicate: `${DKG}kaUal`, object: UAL, graph: metaGraph },
    { subject: UAL, predicate: `${DKG}contextGraph`, object: `did:dkg:context-graph:${CG}`, graph: metaGraph },
    { subject: UAL, predicate: `${DKG}assertionVersion`, object: `"3"^^<${XSD_INTEGER}>`, graph: metaGraph },
    { subject: UAL, predicate: `${DKG}assertionGraph`, object: vmGraph, graph: metaGraph },
    { subject: UAL, predicate: `${DKG}status`, object: '"confirmed"', graph: metaGraph },
    { subject: UAL, predicate: `${DKG}publicTripleCount`, object: `"${payload.length}"^^<${XSD_INTEGER}>`, graph: metaGraph },
    { subject: UAL, predicate: `${DKG}privateTripleCount`, object: `"${privateTripleCount}"^^<${XSD_INTEGER}>`, graph: metaGraph },
    ...(privateMerkleRoot === undefined
      ? []
      : [{ subject: UAL, predicate: `${DKG}privateMerkleRoot`, object: `"${privateMerkleRoot}"`, graph: metaGraph }]),
    { subject: UAL, predicate: `${DKG}merkleRoot`, object: `"${merkleRoot}"`, graph: metaGraph },
    ...(subGraphName === undefined
      ? []
      : [{ subject: UAL, predicate: `${DKG}subGraphName`, object: `"${subGraphName}"`, graph: metaGraph }]),
  ];
  return {
    asset: {
      merkleRootHex: fixtureRoot(metadataQuads),
      contextGraphId: CG,
      ual: UAL,
      assertionVersion: 3n,
      assertionGraph: vmGraph,
      metaGraph,
      dataQuads: payload,
      metadataQuads,
    },
    swmGraph,
    swmMetaGraph: subGraphName
      ? `did:dkg:context-graph:${CG}/${subGraphName}/_shared_memory_meta`
      : `did:dkg:context-graph:${CG}/_shared_memory_meta`,
    headSubject: `${UAL}#dkg-swm-head`,
    payload,
    ...(subGraphName === undefined ? {} : { subGraphName }),
    privateTripleCount,
    ...(privateMerkleRoot === undefined ? {} : { privateMerkleRoot }),
  };
}

async function seedTwin(
  store: OxigraphStore,
  input: ReturnType<typeof fixture>,
  options: Readonly<{
    swmObject?: string;
    vmObject?: string;
    headVersion?: bigint;
  }> = {},
): Promise<void> {
  const version = options.headVersion ?? input.asset.assertionVersion;
  await store.insert([
    ...input.payload.map((quad) => ({
      ...quad,
      ...(options.vmObject === undefined ? {} : { object: options.vmObject }),
    })),
    ...input.asset.metadataQuads,
    ...input.payload.map((quad) => ({
      ...quad,
      graph: input.swmGraph,
      ...(options.swmObject === undefined ? {} : { object: options.swmObject }),
    })),
    {
      subject: input.headSubject,
      predicate: `${DKG}contentScopeVersion`,
      object: `"${GRAPH_KA_CONTENT_SCOPE_VERSION}"^^<${XSD_INTEGER}>`,
      graph: input.swmMetaGraph,
    },
    {
      subject: input.headSubject,
      predicate: `${DKG}kaUal`,
      object: UAL,
      graph: input.swmMetaGraph,
    },
    {
      subject: input.headSubject,
      predicate: `${DKG}assertionVersion`,
      object: `"${version.toString()}"^^<${XSD_INTEGER}>`,
      graph: input.swmMetaGraph,
    },
    {
      subject: input.headSubject,
      predicate: `${DKG}assertionGraph`,
      object: input.swmGraph,
      graph: input.swmMetaGraph,
    },
    {
      subject: input.headSubject,
      predicate: `${DKG}shareOperationId`,
      object: `"${OPERATION_ID}"`,
      graph: input.swmMetaGraph,
    },
    {
      subject: `urn:dkg:share:${CG}:${OPERATION_ID}`,
      predicate: `${DKG}shareOperationId`,
      object: `"${OPERATION_ID}"`,
      graph: input.swmMetaGraph,
    },
    {
      subject: `urn:dkg:share:${CG}:${OPERATION_ID}`,
      predicate: `${DKG}kaUal`,
      object: UAL,
      graph: input.swmMetaGraph,
    },
    {
      subject: `urn:dkg:share:${CG}:${OPERATION_ID}`,
      predicate: `${DKG}assertionVersion`,
      object: `"${version.toString()}"^^<${XSD_INTEGER}>`,
      graph: input.swmMetaGraph,
    },
    {
      subject: `urn:dkg:share:${CG}:${OPERATION_ID}`,
      predicate: `${DKG}publicQuadsDigest`,
      object: `"${workspacePublicQuadsDigest(input.payload)}"`,
      graph: input.swmMetaGraph,
    },
    {
      subject: `urn:dkg:share:${CG}:${OPERATION_ID}`,
      predicate: `${DKG}publicQuadsCount`,
      object: `"${input.payload.length}"^^<${XSD_INTEGER}>`,
      graph: input.swmMetaGraph,
    },
    {
      subject: `urn:dkg:share:${CG}:${OPERATION_ID}`,
      predicate: `${DKG}privateTripleCount`,
      object: `"${input.privateTripleCount}"^^<${XSD_INTEGER}>`,
      graph: input.swmMetaGraph,
    },
    ...(input.privateMerkleRoot === undefined
      ? []
      : [{
          subject: `urn:dkg:share:${CG}:${OPERATION_ID}`,
          predicate: `${DKG}privateMerkleRoot`,
          object: `"${input.privateMerkleRoot}"`,
          graph: input.swmMetaGraph,
        }]),
  ]);
}

function descriptorFor(input: ReturnType<typeof fixture>) {
  return {
    metaGraph: input.swmMetaGraph,
    headSubject: input.headSubject,
    operationSubject: `urn:dkg:share:${CG}:${OPERATION_ID}`,
    kaUal: UAL,
    assertionVersion: input.asset.assertionVersion.toString(),
    assertionGraph: input.swmGraph,
    shareOperationId: OPERATION_ID,
    publicQuadsDigest: workspacePublicQuadsDigest(input.payload),
    publicQuadsCount: input.payload.length,
    privateTripleCount: input.privateTripleCount,
    ...(input.subGraphName === undefined ? {} : { subGraphName: input.subGraphName }),
    ...(input.privateMerkleRoot === undefined
      ? {}
      : { privateMerkleRoot: input.privateMerkleRoot }),
    publicSnapshotRef: workspacePublicQuadsDigest(input.payload),
    publisherPeerId: 'peer-source',
    metadataQuads: [],
  } as const;
}

function catalogEvidenceFor(input: ReturnType<typeof fixture>) {
  const expectedMerkleRoot = ethers.hexlify(computeFlatKCRootV10(
    input.payload.map((quad) => ({ ...quad, graph: '' })),
    input.privateMerkleRoot === undefined ? [] : [ethers.getBytes(input.privateMerkleRoot)],
  ));
  return {
    contextGraphId: CG,
    kaUal: UAL,
    assertionVersion: input.asset.assertionVersion.toString(),
    publicQuadsDigest: workspacePublicQuadsDigest(input.payload),
    publicQuadsCount: input.payload.length,
    privateTripleCount: input.privateTripleCount,
    ...(input.subGraphName === undefined ? {} : { subGraphName: input.subGraphName }),
    ...(input.privateMerkleRoot === undefined
      ? {}
      : { privateMerkleRoot: input.privateMerkleRoot }),
    expectedMerkleRoot,
  } as const;
}

describe('durable VM / SWM tier reconciliation', () => {
  for (const arrival of ['vm', 'swm', 'catalog'] as const) {
    it.each(['absent', 'partial', 'ambiguous', 'exact', 'unexpected'] as const)(`${arrival} classifies %s head state with one read`, async state => {
      const store = new OxigraphStore(), input = fixture();
      await seedTwin(store, input); await store.dropGraph(input.swmGraph);
      if (state === 'absent') await store.deleteByPattern({ graph: input.swmMetaGraph, subject: input.headSubject });
      if (state === 'partial') await store.deleteByPattern({ graph: input.swmMetaGraph, subject: input.headSubject, predicate: `${DKG}shareOperationId` });
      if (state === 'ambiguous') await store.insert([{ graph: input.swmMetaGraph, subject: input.headSubject,
        predicate: `${DKG}assertionVersion`, object: '"999"' }]);
      const original = store.query.bind(store);
      const query = vi.spyOn(store, 'query').mockImplementation((sparql, options) =>
        state === 'unexpected' && options?.source === 'agent.durableSync.finalizedSwmTwin.readHead'
          ? Promise.resolve({ type: 'quads', quads: [] }) : original(sparql, options));
      const retire = vi.fn(async () => {}), common = { store, retire, writeLocks: new Map<string, Promise<void>>() };
      const outcome = arrival === 'vm' ? await reconcileFinalizedSwmTwin({ ...common, asset: input.asset })
        : arrival === 'swm' ? await reconcileFinalizedSwmTwinFromDescriptor({ ...common, contextGraphId: CG, descriptor: descriptorFor(input) })
        : await reconcileFinalizedSwmTwinFromCatalogProjection({ ...common, evidence: catalogEvidenceFor(input) });
      expect(outcome).toBe(state === 'exact' ? 'retired' : arrival === 'vm' ? 'head-missing-or-ambiguous'
        : arrival === 'swm' && state !== 'absent' ? 'retired-head-residue' : 'already-retired-finalized');
      expect(retire).toHaveBeenCalledTimes(state === 'exact' ? 1 : 0);
      expect(query.mock.calls.filter(([, options]) => options?.source === 'agent.durableSync.finalizedSwmTwin.readHead')).toHaveLength(1);
    });
  }

  it('retires the copy of a share that a node with another system language recorded before all sorted alike', async () => {
    const system = useSystemLanguage('da-DK');
    try {
      const store = new OxigraphStore(), rows = languageDependentRows('urn:asset'), input = fixture(undefined, undefined, rows);
      await seedTwin(store, input);
      const digest = { subject: `urn:dkg:share:${CG}:${OPERATION_ID}`, predicate: `${DKG}publicQuadsDigest`, graph: input.swmMetaGraph };
      await store.deleteByPattern(digest);
      await store.insert([{ ...digest, object: `"${digestInOrderOf('da-DK', rows)}"` }]);
      const retire = vi.fn(async () => {});
      const reconcile = () => reconcileFinalizedSwmTwin({ store, writeLocks: new Map(), asset: input.asset, retire });
      expect(await reconcile()).toBe('retired');
      expect(retire).toHaveBeenCalledTimes(1);

      await store.deleteByPattern(digest);
      await store.insert([{ ...digest, object: `"${digestInOrderOf('da-DK', rows.slice(1))}"` }]);
      expect(await reconcile()).toBe('swm-commitment-mismatch');
    } finally { system.end(); }
  });

  it.each([['letters', ROWS_WITH_LETTERS], ['ASCII', asBlazegraphAnswers(ROWS_WITH_LETTERS)]] as const)(
    'retires the copy of a share whose author named it by its text in %s, with either store', async (_text, rows) => {
      const lane = await openLaneStore();
      try {
        for (const store of [new OxigraphStore(), new BlazegraphTextStore(), lane.store]) {
          const input = fixture(undefined, undefined, rows), retire = vi.fn(async () => {});
          await seedTwin({ insert: (quads: Quad[]) => store.insert(rowsForEveryStore(quads)) } as OxigraphStore, input);
          expect(await reconcileFinalizedSwmTwin({ store, writeLocks: new Map(), asset: input.asset, retire })).toBe('retired');
          await store.delete([{ ...ROWS_WITH_LETTERS[0]!, graph: input.swmGraph }]);
          await store.insert([{ ...rows[0]!, object: '"cafe"', graph: input.swmGraph }]);
          expect(await reconcileFinalizedSwmTwin({ store, writeLocks: new Map(), asset: input.asset, retire })).toBe('content-mismatch');
          expect(retire).toHaveBeenCalledTimes(1);
        }
      } finally { await lane.close(); }
    });

  it.each([undefined, 'code'])('does not reread finalized VM when no SWM head exists for subgraph %s', async (subGraphName) => {
    const store = new OxigraphStore();
    const input = fixture(subGraphName);
    await store.insert([...input.payload, ...input.asset.metadataQuads]);
    const query = vi.spyOn(store, 'query');
    const retire = vi.fn(async () => {});

    await expect(reconcileFinalizedSwmTwin({
      store,
      writeLocks: new Map(),
      asset: input.asset,
      retire,
    })).resolves.toBe('head-missing-or-ambiguous');

    expect(retire).not.toHaveBeenCalled();
    expect(query.mock.calls.map(([, options]) => options?.source)).toEqual([
      'agent.durableSync.finalizedSwmTwin.readHead',
    ]);
  });

  it('reconciles a later SWM arrival after a VM-first absence check', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await store.insert([...input.payload, ...input.asset.metadataQuads]);
    const writeLocks = new Map<string, Promise<void>>();
    const retire = vi.fn(async (candidate: FinalizedSwmTwinRetirement) => {
      await store.dropGraph(candidate.swmGraph);
    });

    await expect(reconcileFinalizedSwmTwin({
      store,
      writeLocks,
      asset: input.asset,
      retire,
    })).resolves.toBe('head-missing-or-ambiguous');
    expect(retire).not.toHaveBeenCalled();

    await seedTwin(store, input);
    await expect(reconcileFinalizedSwmTwinFromDescriptor({
      store,
      writeLocks,
      contextGraphId: CG,
      descriptor: descriptorFor(input),
      retire,
    })).resolves.toBe('retired');
    expect(retire).toHaveBeenCalledTimes(1);
    expect(await store.countQuads(input.swmGraph)).toBe(0);
    expect(await store.countQuads(input.asset.assertionGraph)).toBe(input.payload.length);
  });

  it('preserves SWM when VM changes after the head check', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input);
    const originalQuery = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      const result = await originalQuery(sparql, options);
      if (options?.source === 'agent.durableSync.finalizedSwmTwin.readHead') {
        await store.replaceGraph(input.asset.assertionGraph, input.payload.map((quad) => ({
          ...quad,
          object: '"updated-after-head-check"',
        })));
      }
      return result;
    });
    const retire = vi.fn(async () => {});

    await expect(reconcileFinalizedSwmTwin({
      store,
      writeLocks: new Map(),
      asset: input.asset,
      retire,
    })).resolves.toBe('vm-changed');
    expect(retire).not.toHaveBeenCalled();
    expect(await store.countQuads(input.swmGraph)).toBe(input.payload.length);
  });

  it.each(['swm', 'catalog'] as const)('preserves VM-proof-first failure for %s arrival', async (arrival) => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input, { vmObject: '"changed-after-materialization"' });
    const originalQuery = store.query.bind(store);
    const query = vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      if (options?.source === 'agent.durableSync.finalizedSwmTwin.readHead') {
        throw new Error('head read must not supersede the VM mismatch');
      }
      return originalQuery(sparql, options);
    });
    const retire = vi.fn(async () => {});
    const common = { store, writeLocks: new Map<string, Promise<void>>(), retire };
    const reconciliation = arrival === 'swm'
      ? reconcileFinalizedSwmTwinFromDescriptor({
          ...common,
          contextGraphId: CG,
          descriptor: descriptorFor(input),
        })
      : reconcileFinalizedSwmTwinFromCatalogProjection({
          ...common,
          evidence: catalogEvidenceFor(input),
        });

    await expect(reconciliation).resolves.toBe('vm-changed');
    expect(retire).not.toHaveBeenCalled();
    expect(query.mock.calls.map(([, options]) => options?.source)).toEqual([
      'agent.durableSync.finalizedSwmTwin.readGraph',
    ]);
  });

  it.each([undefined, 'code'])('retires an exact finalized twin for subgraph %s', async (subGraphName) => {
    const store = new OxigraphStore();
    const input = fixture(subGraphName);
    await seedTwin(store, input);
    const retire = vi.fn(async (candidate: FinalizedSwmTwinRetirement) => {
      await store.dropGraph(candidate.swmGraph);
    });

    await expect(reconcileFinalizedSwmTwin({
      store,
      writeLocks: new Map(),
      asset: input.asset,
      retire,
    })).resolves.toBe('retired');

    expect(retire).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId: CG,
      kaUal: UAL,
      swmGraph: input.swmGraph,
      agentAddress: AUTHOR,
      kaNumber: 17n,
      ...(subGraphName === undefined ? {} : { subGraphName }),
    }));
    expect(await store.countQuads(input.swmGraph)).toBe(0);
  });

  it('retires an exact SWM snapshot that arrives after finalized VM', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input);
    const retire = vi.fn(async (candidate: FinalizedSwmTwinRetirement) => {
      await store.dropGraph(candidate.swmGraph);
    });

    await expect(reconcileFinalizedSwmTwinFromDescriptor({
      store,
      writeLocks: new Map(),
      contextGraphId: CG,
      descriptor: descriptorFor(input),
      retire,
    })).resolves.toBe('retired');

    expect(retire).toHaveBeenCalledTimes(1);
    expect(await store.countQuads(input.swmGraph)).toBe(0);
  });

  it.each([undefined, 'code'])(
    'retires an exact catalog-staged SWM twin without a WorkspaceOperation head for subgraph %s',
    async (subGraphName) => {
      const store = new OxigraphStore();
      const input = fixture(subGraphName);
      await seedTwin(store, input);
      const root = fixture();
      if (subGraphName !== undefined) {
        expect(input.swmGraph).not.toBe(root.swmGraph);
        await store.insert(root.payload.map((quad) => ({ ...quad, graph: root.swmGraph })));
      }
      await store.deleteByPattern({ graph: input.swmMetaGraph, subject: input.headSubject });
      await store.deleteByPattern({
        graph: input.swmMetaGraph,
        subject: `urn:dkg:share:${CG}:${OPERATION_ID}`,
      });
      const retire = vi.fn(async (candidate: FinalizedSwmTwinRetirement) => {
        await store.dropGraph(candidate.swmGraph);
      });

      await expect(reconcileFinalizedSwmTwinFromCatalogProjection({
        store,
        writeLocks: new Map(),
        evidence: catalogEvidenceFor(input),
        retire,
      })).resolves.toBe('retired');

      expect(retire).toHaveBeenCalledWith(expect.objectContaining({
        contextGraphId: CG,
        swmGraph: input.swmGraph,
        ...(subGraphName === undefined ? {} : { subGraphName }),
      }));
      expect(await store.countQuads(input.swmGraph)).toBe(0);
      if (subGraphName !== undefined) {
        expect(await store.countQuads(root.swmGraph)).toBe(root.payload.length);
      }
    },
  );

  it('preserves a catalog-staged SWM twin when the author-signed root differs', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input);
    await store.deleteByPattern({ graph: input.swmMetaGraph, subject: input.headSubject });
    await store.deleteByPattern({
      graph: input.swmMetaGraph,
      subject: `urn:dkg:share:${CG}:${OPERATION_ID}`,
    });
    const retire = vi.fn(async () => {});

    await expect(reconcileFinalizedSwmTwinFromCatalogProjection({
      store,
      writeLocks: new Map(),
      evidence: {
        ...catalogEvidenceFor(input),
        expectedMerkleRoot: `0x${'ff'.repeat(32)}`,
      },
      retire,
    })).resolves.toBe('vm-metadata-mismatch');

    expect(retire).not.toHaveBeenCalled();
    expect(await store.countQuads(input.swmGraph)).toBe(input.payload.length);
  });

  it.each(['vm-arrival', 'swm-arrival'] as const)(
    'retires a byte-identical twin with matching private commitments on %s',
    async (arrival) => {
      const store = new OxigraphStore();
      const privateMerkleRoot = `0x${'ab'.repeat(32)}`;
      const input = fixture(undefined, { tripleCount: 1, merkleRoot: privateMerkleRoot });
      await seedTwin(store, input);
      const retire = vi.fn(async (candidate: FinalizedSwmTwinRetirement) => {
        await store.dropGraph(candidate.swmGraph);
      });

      const result = arrival === 'vm-arrival'
        ? reconcileFinalizedSwmTwin({
            store,
            writeLocks: new Map(),
            asset: input.asset,
            retire,
          })
        : reconcileFinalizedSwmTwinFromDescriptor({
            store,
            writeLocks: new Map(),
            contextGraphId: CG,
            descriptor: descriptorFor(input),
            retire,
          });

      await expect(result).resolves.toBe('retired');
      expect(retire).toHaveBeenCalledTimes(1);
      expect(await store.countQuads(input.swmGraph)).toBe(0);
    },
  );

  it('parses and reconciles a matching non-zero private commitment end to end', async () => {
    const store = new OxigraphStore();
    const privateMerkleRoot = `0x${'cd'.repeat(32)}`;
    const input = fixture(undefined, { tripleCount: 1, merkleRoot: privateMerkleRoot });
    await seedTwin(store, input);
    const operationSubject = `urn:dkg:share:${CG}:${OPERATION_ID}`;
    const parsedMeta: Quad[] = [
      ...generateKnowledgeAssetShareMetadata({
        shareOperationId: OPERATION_ID,
        contextGraphId: CG,
        kaUal: UAL,
        assertionVersion: 3,
        publicTripleCount: input.payload.length,
        privateTripleCount: 1,
        privateMerkleRoot: ethers.getBytes(privateMerkleRoot),
        publisherPeerId: 'peer-source',
        timestamp: new Date(0),
      }, input.swmMetaGraph),
      {
        subject: operationSubject,
        predicate: `${DKG}publicQuadsDigest`,
        object: `"${workspacePublicQuadsDigest(input.payload)}"`,
        graph: input.swmMetaGraph,
      },
      {
        subject: operationSubject,
        predicate: `${DKG}publicSnapshotRef`,
        object: `"${workspacePublicQuadsDigest(input.payload)}"`,
        graph: input.swmMetaGraph,
      },
      {
        subject: input.headSubject,
        predicate: `${DKG}contentScopeVersion`,
        object: `"${GRAPH_KA_CONTENT_SCOPE_VERSION}"^^<${XSD_INTEGER}>`,
        graph: input.swmMetaGraph,
      },
      { subject: input.headSubject, predicate: `${DKG}kaUal`, object: UAL, graph: input.swmMetaGraph },
      {
        subject: input.headSubject,
        predicate: `${DKG}assertionVersion`,
        object: `"3"^^<${XSD_INTEGER}>`,
        graph: input.swmMetaGraph,
      },
      {
        subject: input.headSubject,
        predicate: `${DKG}assertionGraph`,
        object: input.swmGraph,
        graph: input.swmMetaGraph,
      },
      {
        subject: input.headSubject,
        predicate: `${DKG}shareOperationId`,
        object: `"${OPERATION_ID}"`,
        graph: input.swmMetaGraph,
      },
    ];
    const descriptors = parseGraphScopedSwmRecoveryDescriptors({
      contextGraphId: CG,
      metaQuads: parsedMeta,
    });
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0]).toMatchObject({
      privateTripleCount: 1,
      privateMerkleRoot: privateMerkleRoot.toLowerCase(),
    });
    const retire = vi.fn(async (candidate: FinalizedSwmTwinRetirement) => {
      await store.dropGraph(candidate.swmGraph);
    });

    await expect(reconcileFinalizedSwmTwinFromDescriptor({
      store,
      writeLocks: new Map(),
      contextGraphId: CG,
      descriptor: descriptors[0]!,
      retire,
    })).resolves.toBe('retired');
    expect(retire).toHaveBeenCalledTimes(1);
  });

  it('preserves a newer or different SWM revision', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input, { swmObject: '"newer"' });
    const retire = vi.fn(async () => {});

    await expect(reconcileFinalizedSwmTwin({
      store,
      writeLocks: new Map(),
      asset: input.asset,
      retire,
    })).resolves.toBe('content-mismatch');
    expect(retire).not.toHaveBeenCalled();
    expect(await store.countQuads(input.swmGraph)).toBe(input.payload.length);
  });

  it('preserves SWM when its active operation has a different private commitment', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input);
    const operationSubject = `urn:dkg:share:${CG}:${OPERATION_ID}`;
    await store.deleteByPattern({
      graph: input.swmMetaGraph,
      subject: operationSubject,
      predicate: `${DKG}privateTripleCount`,
    });
    await store.insert([
      {
        subject: operationSubject,
        predicate: `${DKG}privateTripleCount`,
        object: `"1"^^<${XSD_INTEGER}>`,
        graph: input.swmMetaGraph,
      },
      {
        subject: operationSubject,
        predicate: `${DKG}privateMerkleRoot`,
        object: `"0x${'11'.repeat(32)}"`,
        graph: input.swmMetaGraph,
      },
    ]);
    const retire = vi.fn(async () => {});

    await expect(reconcileFinalizedSwmTwin({
      store,
      writeLocks: new Map(),
      asset: input.asset,
      retire,
    })).resolves.toBe('swm-commitment-mismatch');
    expect(retire).not.toHaveBeenCalled();
  });

  it('requires current VM metadata to remain confirmed at the exact assertion version', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input);
    await store.deleteByPattern({
      graph: input.asset.metaGraph,
      subject: UAL,
      predicate: `${DKG}status`,
    });
    await store.insert([{
      subject: UAL,
      predicate: `${DKG}status`,
      object: '"tentative"',
      graph: input.asset.metaGraph,
    }]);
    const retire = vi.fn(async () => {});

    await expect(reconcileFinalizedSwmTwinFromDescriptor({
      store,
      writeLocks: new Map(),
      contextGraphId: CG,
      descriptor: descriptorFor(input),
      retire,
    })).resolves.toBe('vm-metadata-mismatch');
    expect(retire).not.toHaveBeenCalled();
  });

  it('fails closed when the current head points at another assertion graph', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input);
    await store.deleteByPattern({
      graph: input.swmMetaGraph,
      subject: input.headSubject,
      predicate: `${DKG}assertionGraph`,
    });
    await store.insert([{
      subject: input.headSubject,
      predicate: `${DKG}assertionGraph`,
      object: `${input.swmGraph}-other`,
      graph: input.swmMetaGraph,
    }]);
    const retire = vi.fn(async () => {});

    await expect(reconcileFinalizedSwmTwin({
      store,
      writeLocks: new Map(),
      asset: input.asset,
      retire,
    })).resolves.toBe('head-missing-or-ambiguous');
    expect(retire).not.toHaveBeenCalled();
  });

  it('finishes metadata retirement after a prior attempt removed only the SWM graph', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input);
    const firstRetire = vi.fn(async (candidate: FinalizedSwmTwinRetirement) => {
      await store.dropGraph(candidate.swmGraph);
      throw new Error('metadata delete failed');
    });
    await expect(reconcileFinalizedSwmTwin({
      store,
      writeLocks: new Map(),
      asset: input.asset,
      retire: firstRetire,
    })).rejects.toThrow('metadata delete failed');

    const retryRetire = vi.fn(async () => {});
    await expect(reconcileFinalizedSwmTwin({
      store,
      writeLocks: new Map(),
      asset: input.asset,
      retire: retryRetire,
    })).resolves.toBe('retired');
    expect(retryRetire).toHaveBeenCalledTimes(1);
  });

  it('classifies a concurrently completed SWM cleanup as terminal for bulk metadata', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input);
    await store.dropGraph(input.swmGraph);
    await store.deleteByPattern({ graph: input.swmMetaGraph, subject: input.headSubject });
    await store.deleteByPattern({
      graph: input.swmMetaGraph,
      subject: `urn:dkg:share:${CG}:${OPERATION_ID}`,
    });
    const retire = vi.fn(async () => {});

    await expect(reconcileFinalizedSwmTwinFromDescriptor({
      store,
      writeLocks: new Map(),
      contextGraphId: CG,
      descriptor: descriptorFor(input),
      retire,
    })).resolves.toBe('already-retired-finalized');
    expect(retire).not.toHaveBeenCalled();
  });

  it('tells a head left in part from an absent copy on the descriptor path, and only there', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input);
    await store.dropGraph(input.swmGraph);
    await store.deleteByPattern({
      graph: input.swmMetaGraph,
      subject: `urn:dkg:share:${CG}:${OPERATION_ID}`,
    });
    // A partial replay left the head without its operation pointer: not exact, and not absent.
    await store.deleteByPattern({
      graph: input.swmMetaGraph,
      subject: input.headSubject,
      predicate: `${DKG}shareOperationId`,
    });
    const retire = vi.fn(async () => {});

    await expect(reconcileFinalizedSwmTwinFromDescriptor({
      store,
      writeLocks: new Map(),
      contextGraphId: CG,
      descriptor: descriptorFor(input),
      retire,
    })).resolves.toBe('retired-head-residue');
    // VM arrivals, including held recovery's compact proof, still reject an inexact head.
    await expect(reconcileFinalizedSwmTwin({
      store, writeLocks: new Map(), asset: input.asset, retire,
    })).resolves.toBe('head-missing-or-ambiguous');
    await expect(reconcileFinalizedSwmTwinFromCommitment({
      store, writeLocks: new Map(), commitment: commitmentFromVmAsset(input.asset), retire,
    })).resolves.toBe('head-missing-or-ambiguous');
    // Catalog receipts keep the outcome they had.
    await expect(reconcileFinalizedSwmTwinFromCatalogProjection({
      store,
      writeLocks: new Map(),
      evidence: catalogEvidenceFor(input),
      retire,
    })).resolves.toBe('already-retired-finalized');
    expect(retire).not.toHaveBeenCalled();
  });

  it('preserves an identical SWM payload when its head is newer than finalized VM', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input, { headVersion: 4n });
    const retire = vi.fn(async () => {});

    await expect(reconcileFinalizedSwmTwin({
      store,
      writeLocks: new Map(),
      asset: input.asset,
      retire,
    })).resolves.toBe('head-version-mismatch');
    expect(retire).not.toHaveBeenCalled();
  });

  it('preserves SWM when the current VM graph no longer matches the authenticated payload', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input, { vmObject: '"changed-after-materialization"' });
    const retire = vi.fn(async () => {});

    await expect(reconcileFinalizedSwmTwin({
      store,
      writeLocks: new Map(),
      asset: input.asset,
      retire,
    })).resolves.toBe('vm-changed');
    expect(retire).not.toHaveBeenCalled();
  });

  it('treats the persistent worker empty-CONSTRUCT bindings shape as an absent VM graph', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input);
    await store.dropGraph(input.asset.assertionGraph);
    const workerShapeStore = new Proxy(store, {
      get(target, property, receiver) {
        if (property === 'query') {
          return async (sparql: string, options?: Parameters<TripleStore['query']>[1]) => {
            if (sparql.includes(`GRAPH <${input.asset.assertionGraph}>`)) {
              return { type: 'bindings' as const, bindings: [] };
            }
            return target.query(sparql, options);
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as TripleStore;
    const retire = vi.fn(async () => {});

    await expect(reconcileFinalizedSwmTwin({
      store: workerShapeStore,
      writeLocks: new Map(),
      asset: input.asset,
      retire,
    })).resolves.toBe('vm-changed');
    expect(retire).not.toHaveBeenCalled();
    expect(await store.countQuads(input.swmGraph)).toBe(input.payload.length);
  });

  it('re-checks the SWM head after waiting behind a live writer', async () => {
    const store = new OxigraphStore();
    const input = fixture();
    await seedTwin(store, input);
    const writeLocks = new Map<string, Promise<void>>();
    const lockKey = swmKaWriteLockKey(CG, undefined, UAL);
    let release!: () => void;
    let held!: () => void;
    const acquired = new Promise<void>((resolve) => { held = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const writer = withKeyedLocks(writeLocks, [lockKey], async () => {
      held();
      await gate;
      await store.deleteByPattern({
        graph: input.swmMetaGraph,
        subject: input.headSubject,
        predicate: `${DKG}assertionVersion`,
      });
      await store.insert([{
        subject: input.headSubject,
        predicate: `${DKG}assertionVersion`,
        object: `"4"^^<${XSD_INTEGER}>`,
        graph: input.swmMetaGraph,
      }]);
    });
    await acquired;
    const retire = vi.fn(async () => {});
    const reconciliation = reconcileFinalizedSwmTwin({
      store,
      writeLocks,
      asset: input.asset,
      retire,
    });
    release();
    await writer;

    await expect(reconciliation).resolves.toBe('head-version-mismatch');
    expect(retire).not.toHaveBeenCalled();
  });
});
