// SPDX-License-Identifier: Apache-2.0
/**
 * A KA published at version 1 with version 2 sealed and staged but not
 * published: the workspace head names version 2, the chain and Verified Memory
 * are at version 1. Chain reconcile must settle it from the confirmed copy, and
 * from nothing less.
 */
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { ethers } from 'ethers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TypedEventBus,
  createGraphKnowledgeAssetScope,
  createOperationContext,
  encodeFinalizationMessage,
  generateEd25519Keypair,
  type FinalizationMessageMsg,
} from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import {
  AccessClient,
  AccessHandler,
  computeFlatKCRootV10,
  computePrivateRootV10,
  readConfirmedGraphKnowledgeAssetMetadataEnvelope,
  replaceLocallyTrustedKnowledgeAssetControlEnvelope,
  resolveKnowledgeAssetWorkspaceHead,
  type LocallyTrustedKnowledgeAssetControlEnvelope,
} from '@origintrail-official/dkg-publisher';
import { LOCAL_TRUSTED_KA_CONTROLS_GRAPH, PrivateContentStore, type Quad } from '@origintrail-official/dkg-storage';
import { reconcileContextGraph } from '../src/chain-reconciler.js';
import { resolveConfirmedVmBelowWorkspaceHead } from '../src/confirmed-vm-below-workspace-head.js';
import { FinalizationHandler } from '../src/finalization-handler.js';
import { createCursorState } from '../src/reconcile-cursor.js';
import { parseGraphScopedDescriptor } from '../src/sync/durable-integrity.js';
import { readHeldGraphScopedAssets } from '../src/sync/requester/stored-graph-assets.js';
import { readGraphScopedVmManifest } from '../src/sync/responder/exact-graph-reader.js';
import {
  AUTHOR,
  CG,
  PACKED_KA_ID,
  PUBLISHER,
  UAL,
  createGraphFinalizationFixture,
  graphReconcileInput,
  legacyFinalizationChain,
  reconcileGraphScoped,
  trustedRecoveryEvidence,
  type GraphFinalizationFixture,
  type GraphReconcileInput,
} from './_helpers/graph-finalization-fixture.js';
import {
  stageKnowledgeAssetInSharedMemory,
  type StagedKnowledgeAssetSeal,
} from './_helpers/staged-knowledge-asset.js';
import { storeKnowledgeAssetThroughSync } from './_helpers/synced-knowledge-asset.js';

type Published = Awaited<ReturnType<GraphFinalizationFixture['stageGraph']>>;
type VersionView = NonNullable<Awaited<ReturnType<NonNullable<ChainAdapter['readKnowledgeAssetVersionSnapshot']>>>>;
type Controls = LocallyTrustedKnowledgeAssetControlEnvelope;

const META = `did:dkg:context-graph:${CG}/_meta`;
const DKG = 'http://dkg.io/ontology/';
const OTHER_ROOT = `0x${'5a'.repeat(32)}`;
const OTHER_CONTEXT_GRAPH = 'did:dkg:context-graph:elsewhere';
const ATTRIBUTION = 'http://www.w3.org/ns/prov#wasAttributedTo';
/** The chain head a reconcile pass starts from. */
const HEAD = 500;

const integer = (value: number | string) => `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
const triple = (subject: string, value: string): Quad => (
  { subject, predicate: 'urn:predicate:value', object: `"${value}"`, graph: '' }
);
const PUBLISHED_CONTENT = [triple('urn:asset:one', 'one'), triple('urn:asset:two', 'two')];
const PRIVATE_CONTENT = [triple('urn:asset:secret', 'hidden')];
const DRAFT_CONTENT = [triple('urn:draft:one', 'draft'), triple('urn:draft:two', 'draft-two')];
/** The same content with its letters `o` escaped. A store gives them back unescaped, the recorded fingerprint does not follow. */
const respelled = (content: Quad[]) => content.map((quad) => ({ ...quad, object: quad.object.replaceAll('o', String.raw`\u006F`) }));
/** About 12 MB, above the limits of an exact graph read. */
const largeContent = (triples: number, literalLength: number) => (
  Array.from({ length: triples }, (_, index) => triple(`urn:large:${index}`, 'x'.repeat(literalLength)))
);

describe('confirmed VM below a workspace head of another version', () => {
  let store: GraphFinalizationFixture['store'];
  let graphManager: GraphFinalizationFixture['graphManager'];
  let stageGraph: GraphFinalizationFixture['stageGraph'];
  let makePublicReconcileHandler: GraphFinalizationFixture['makePublicReconcileHandler'];
  let expectGraphScopedMetadata: GraphFinalizationFixture['expectGraphScopedMetadata'];

  beforeEach(async () => {
    ({
      store, graphManager, stageGraph, makePublicReconcileHandler, expectGraphScopedMetadata,
    } = createGraphFinalizationFixture());
    await declareContextGraph(`did:dkg:context-graph:${CG}`);
  });

  /** Queries and private access look only at the metadata of context graphs this node has declared. */
  const declareContextGraph = (contextGraph: string) => store.insert([{
    subject: contextGraph,
    predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
    object: 'https://dkg.network/ontology#ContextGraph',
    graph: `${contextGraph}/_meta`,
  }]);

  /** Every row in the store, so a test can show that nothing was written. */
  async function storeRows(): Promise<string[]> {
    const rows = await store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }');
    if (rows.type !== 'bindings') throw new Error('expected store rows');
    return rows.bindings.map((row) => JSON.stringify([row['g'], row['s'], row['p'], row['o']])).sort();
  }

  async function copyMetadata(): Promise<Quad[]> {
    const rows = await store.query(`SELECT ?p ?o WHERE { GRAPH <${META}> { <${UAL}> ?p ?o } }`);
    if (rows.type !== 'bindings') throw new Error('expected metadata rows');
    return rows.bindings.map((row) => ({ subject: UAL, predicate: row['p']!, object: row['o']!, graph: META }));
  }

  async function setMetadata(field: string, ...objects: string[]): Promise<void> {
    await store.deleteByPattern({ graph: META, subject: UAL, predicate: `${DKG}${field}` });
    await store.insert(objects.map((object) => (
      { subject: UAL, predicate: `${DKG}${field}`, object, graph: META }
    )));
  }

  /** Seal and stage a version in Shared Memory, in place of the one there. */
  async function stageVersion(
    { message, swmGraph }: Published,
    assertionVersion: string,
    triples: Quad[],
    seal: StagedKnowledgeAssetSeal = {},
  ): Promise<void> {
    await store.dropGraph(swmGraph);
    await stageKnowledgeAssetInSharedMemory({
      store,
      contextGraphId: CG,
      scope: createGraphKnowledgeAssetScope(UAL, assertionVersion),
      triples,
      shareOperationId: `staged-version-${assertionVersion}`,
      publisherPeerId: '12D3KooWPublisher',
      privateMerkleRoot: message.privateMerkleRoot,
      privateTripleCount: message.privateTripleCount,
      subGraphName: message.subGraphName,
      ...seal,
    });
  }

  /**
   * Version 1 confirmed in Verified Memory from its finalization message. The
   * share before it left the access controls that this node trusts; `trusted`
   * makes them differ from those of the message, and `null` leaves none.
   */
  async function publish({ subGraphName, trusted, ...access }: {
    subGraphName?: string;
    accessPolicy?: Controls['accessPolicy'];
    allowedPeers?: string[];
    trusted?: Partial<Controls> | null;
  } = {}): Promise<Published> {
    const published = await stageGraph(undefined, subGraphName);
    const { message } = published;
    if (trusted !== null) {
      await replaceLocallyTrustedKnowledgeAssetControlEnvelope(
        store, UAL, { assertionVersion: '1', merkleRoot: message.kcMerkleRoot },
        { accessPolicy: 'ownerOnly', allowedPeers: [], publisherPeerId: '12D3KooWPublisher', ...access, ...trusted },
      );
    }
    await new FinalizationHandler(store, legacyFinalizationChain())
      .handleFinalizationMessage(encodeFinalizationMessage({ ...message, ...access }), CG, '12D3KooWPublisher');
    return published;
  }

  /** The copy as sync writes it from a peer, over whatever is there. */
  const replayThroughSync = ({ message }: Published, assertionVersion = '1', triples = PUBLISHED_CONTENT) => (
    storeKnowledgeAssetThroughSync({
      store, contextGraphId: CG, scope: createGraphKnowledgeAssetScope(UAL, assertionVersion), triples,
      subGraphName: message.subGraphName,
      privateMerkleRoot: message.privateMerkleRoot, privateTripleCount: message.privateTripleCount,
    })
  );

  async function publishThenStageNewer(options?: Parameters<typeof publish>[0]): Promise<Published> {
    const published = await publish(options);
    await stageVersion(published, '2', DRAFT_CONTENT);
    return published;
  }

  /**
   * A chain at version 1 with one coherent view of it at the pass's head. Its
   * separate version count always answers 1, as an endpoint that lags behind
   * would, so only the view can refuse.
   */
  function chainAtVersionOne(
    message: FinalizationMessageMsg,
    view: Partial<VersionView> = {},
    overrides: Partial<ChainAdapter> = {},
    whileAsked: () => Promise<unknown> = async () => {},
  ): FinalizationHandler {
    return makePublicReconcileHandler(message, {
      readKnowledgeAssetVersionSnapshot: async () => {
        await whileAsked();
        return {
          latestRoot: ethers.hexlify(message.kcMerkleRoot),
          rootCount: 1n,
          latestAuthor: AUTHOR,
          latestPublisher: PUBLISHER,
          blockNumber: HEAD,
          ...view,
        };
      },
      ...overrides,
    });
  }

  const reconcile = (
    handler: FinalizationHandler,
    message: FinalizationMessageMsg,
    overrides: Partial<GraphReconcileInput> = {},
  ) => reconcileGraphScoped(handler, message, {
    versionBlock: HEAD, minFinalizedBlock: HEAD, ...overrides,
  });

  /** The settlement's own answer, with its reason. */
  const resolveBelowHead = (
    message: FinalizationMessageMsg, asked: Partial<GraphReconcileInput>, whileAsked: () => Promise<unknown>,
  ) => {
    const readKnowledgeAssetVersionSnapshot = async () => {
      await whileAsked();
      return {
        latestRoot: ethers.hexlify(message.kcMerkleRoot), rootCount: 1n, latestAuthor: AUTHOR, latestPublisher: PUBLISHER, blockNumber: HEAD,
      };
    };
    const chain = { readKnowledgeAssetVersionSnapshot, getMerkleRootCount: async () => 1n } as unknown as ChainAdapter;
    return resolveConfirmedVmBelowWorkspaceHead(store, chain, {
      ...graphReconcileInput(message), headAssertionVersion: '2', minFinalizedBlock: HEAD, ...asked,
    });
  };

  const rootOf = (content: Quad[], message: FinalizationMessageMsg) => (
    computeFlatKCRootV10(content, [message.privateMerkleRoot!])
  );

  describe('settles from the confirmed copy', () => {
    it('at the chain version, and writes nothing', async () => {
      const { message } = await publishThenStageNewer();
      const before = await storeRows();

      await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('already-confirmed');

      expect(await storeRows()).toEqual(before);
      await expect(resolveKnowledgeAssetWorkspaceHead({
        store, graphManager, contextGraphId: CG, kaUal: UAL,
      })).resolves.toMatchObject({ assertionVersion: '2' });
    });

    it('when the staged version has other counts and another private root', async () => {
      const published = await publish();
      const privateMerkleRoot = computePrivateRootV10([
        triple('urn:draft:secret', 'hidden'), triple('urn:draft:secret-two', 'hidden-two'),
      ]);
      await stageVersion(published, '2', [...DRAFT_CONTENT, triple('urn:draft:three', 'draft-three')], {
        privateMerkleRoot, privateTripleCount: 2,
      });
      const before = await storeRows();

      await expect(reconcile(chainAtVersionOne(published.message), published.message))
        .resolves.toBe('already-confirmed');
      expect(await storeRows()).toEqual(before);
    });

    it('when the staged version changes only the access policy, and keeps the confirmed policy', async () => {
      const published = await publish();
      const { message } = published;
      await stageVersion(published, '2', PUBLISHED_CONTENT, { accessPolicy: 'public' });
      const before = await storeRows();
      const privateGraph = { getContextGraphAccessPolicy: async () => 1 };

      await expect(reconcile(chainAtVersionOne(message, {}, privateGraph), message))
        .resolves.toBe('already-confirmed');
      expect(await storeRows()).toEqual(before);
      await expectGraphScopedMetadata(`<${DKG}accessPolicy> "ownerOnly"`);

      // The same root at version 2 is the policy update itself: not settled.
      await expect(reconcile(chainAtVersionOne(message, { rootCount: 2n }, {
        ...privateGraph, getMerkleRootCount: async () => 2n,
      }), message)).resolves.toBe('verified-vm-metadata-pending');
      expect(await storeRows()).toEqual(before);
    });

    it('when the staged version spells the same content in another way', async () => {
      const published = await publish();
      const { message, vmGraph } = published;
      await stageVersion(published, '2', PUBLISHED_CONTENT);
      // Both spellings have one root and two digests, so the staged version
      // verifies in Shared Memory and not against the confirmed content.
      const query = store.query.bind(store);
      vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
        const result = await query(sparql, options);
        if (result.type !== 'bindings' || !sparql.includes(vmGraph)) return result;
        return { ...result, bindings: result.bindings.map((row) => Object.fromEntries(
          Object.entries(row).map(([name, term]) => [name, term === '"one"' ? String.raw`"\u006Fne"` : term]),
        )) };
      });
      const before = await storeRows();

      await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('already-confirmed');
      expect(await storeRows()).toEqual(before);
    });

    // The staged graph can disagree with its head as well as with the chain.
    // None of that says anything about the confirmed copy.
    it.each<[string, (published: Published) => Promise<unknown>]>([
      ['has fewer triples than its head counts', ({ swmGraph }) => store.deleteByPattern({
        graph: swmGraph, subject: 'urn:draft:two',
      })],
      ['is the confirmed content again', async ({ swmGraph }) => {
        await store.dropGraph(swmGraph);
        await store.insert(PUBLISHED_CONTENT.map((quad) => ({ ...quad, graph: swmGraph })));
      }],
    ])('when the staged content %s', async (_name, change) => {
      const published = await publishThenStageNewer();
      await change(published);
      const before = await storeRows();

      await expect(reconcile(chainAtVersionOne(published.message), published.message))
        .resolves.toBe('already-confirmed');
      expect(await storeRows()).toEqual(before);
    });

    // The head names the copy's own version, but was recorded for rows that this node does not hold. It says
    // nothing about the copy, and a fetch cannot change that: peers serve the content that is already here.
    describe.each<[string, (published: Published) => Promise<unknown>]>([
      ['another spelling of the same content', (published) => stageVersion(published, '1', respelled(PUBLISHED_CONTENT))],
      ['another draft', (published) => stageVersion(published, '1', DRAFT_CONTENT)],
      ['a draft with other counts and another private root', (published) => {
        const secrets = [triple('urn:draft:secret', 'hidden'), triple('urn:draft:secret-two', 'hidden-two')];
        return stageVersion(published, '1', [...DRAFT_CONTENT, triple('urn:draft:three', 'draft-three')], {
          privateMerkleRoot: computePrivateRootV10(secrets), privateTripleCount: secrets.length,
        });
      }],
      ['another spelling, with nothing staged any more', async (published) => {
        await stageVersion(published, '1', respelled(PUBLISHED_CONTENT));
        await store.dropGraph(published.swmGraph);
      }],
    ])('under a head of its own version that was recorded for %s', (_name, stage) => {
      const headVersion = async () => (await resolveKnowledgeAssetWorkspaceHead({
        store, graphManager, contextGraphId: CG, kaUal: UAL,
      }))?.assertionVersion;

      it('at the chain version, and writes nothing', async () => {
        const published = await publish();
        const { message } = published;
        await stage(published);
        await expect(headVersion()).resolves.toBe('1');
        const before = await storeRows();

        await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('already-confirmed');
        expect(await storeRows()).toEqual(before);
        await expectGraphScopedMetadata(`<${DKG}transactionHash> "${message.txHash}"`);
      });

      it('as sync left it, beside a trusted record of another root', async () => {
        const published = await publish({ trusted: null });
        const { message } = published;
        await replayThroughSync(published);
        await replaceLocallyTrustedKnowledgeAssetControlEnvelope(
          store, UAL, { assertionVersion: '1', merkleRoot: ethers.getBytes(OTHER_ROOT) },
          { accessPolicy: 'ownerOnly', allowedPeers: [], publisherPeerId: '12D3KooWPublisher' },
        );
        await stage(published);
        const before = await storeRows();

        await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('already-confirmed');
        expect(await storeRows()).toEqual(before);
      });

      it.each<[string, (published: Published) => Promise<unknown>, Partial<VersionView>]>([
        ['the copy lost a triple', ({ vmGraph }) => store.deleteByPattern({ graph: vmGraph, subject: 'urn:asset:one' }), {}],
        ['the copy lost its content', ({ vmGraph }) => store.dropGraph(vmGraph), {}],
        ['the copy is only tentative', () => setMetadata('status', '"tentative"'), {}],
        ['the copy is served with a wider policy than this node trusts', () => setMetadata('accessPolicy', '"public"'), {}],
        ['the chain has a newer version of the same root', async () => {}, { rootCount: 2n }],
        ['the chain view is too old', async () => {}, { blockNumber: HEAD - 1 }],
      ])('but not when %s', async (_reason, spoil, view) => {
        const published = await publish();
        const { message } = published;
        await stage(published);
        await spoil(published);
        const before = await storeRows();

        await expect(reconcile(chainAtVersionOne(message, view), message)).resolves.toBe('no-swm');
        expect(await storeRows()).toEqual(before);
      });
    });

    it('at the version of a head whose content is too large to compare, which stays an error without a healthy copy', async () => {
      const published = await stageGraph();
      const { message } = published;
      const content = largeContent(600, 20_000);
      const merkleRoot = await replayThroughSync(published, '1', content);
      await stageVersion(published, '1', content);
      const settle = () => reconcile(
        chainAtVersionOne(message, { latestRoot: ethers.hexlify(merkleRoot) }), message, { merkleRoot },
      );
      const before = await storeRows();

      await expect(settle()).resolves.toBe('already-confirmed');
      expect(await storeRows()).toEqual(before);

      await store.deleteByPattern({ graph: published.vmGraph, subject: 'urn:large:0' });
      await expect(settle()).rejects.toMatchObject({ code: 'NQUADS_BYTE_LIMIT_EXCEEDED' });
    }, 300_000);

    it.each<[string, Quad[], string]>([
      ['as a whole', largeContent(600, 20_000), 'NQUADS_BYTE_LIMIT_EXCEEDED'],
      ['in one page', largeContent(200, 60_000), 'STORE_RESPONSE_TOO_LARGE'],
    ])('when the staged version is too large to read %s, which stays an error without a healthy copy', async (_name, content, code) => {
      const published = await publish();
      const { message, vmGraph } = published;
      await stageVersion(published, '2', content);
      const before = await storeRows();

      await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('already-confirmed');
      expect(await storeRows()).toEqual(before);

      await store.deleteByPattern({ graph: vmGraph, subject: 'urn:asset:one' });
      await expect(reconcile(chainAtVersionOne(message), message)).rejects.toMatchObject({ code });
    });

    it('when the copy itself is above the size limits of a query', async () => {
      const published = await stageGraph();
      const { message } = published;
      const merkleRoot = await replayThroughSync(published, '1', largeContent(600, 20_000));
      await stageVersion(published, '2', DRAFT_CONTENT);
      await expect(new DKGQueryEngine(store).resolveKnowledgeAsset(UAL))
        .rejects.toMatchObject({ code: 'NQUADS_BYTE_LIMIT_EXCEEDED' });

      await expect(reconcile(chainAtVersionOne(message, { latestRoot: ethers.hexlify(merkleRoot) }), message, { merkleRoot }))
        .resolves.toBe('already-confirmed');
    }, 300_000);

    it('in a sub-graph', async () => {
      const { message } = await publishThenStageNewer({ subGraphName: 'named-scope' });
      const before = await storeRows();

      await expect(reconcile(chainAtVersionOne(message), message, { subGraphName: 'named-scope' }))
        .resolves.toBe('already-confirmed');
      expect(await storeRows()).toEqual(before);
    });

    it('with a valid allow list, and keeps its policy and peers', async () => {
      const { message } = await publishThenStageNewer({
        accessPolicy: 'allowList', allowedPeers: ['12D3KooWReader', '12D3KooWOtherReader'],
      });
      const before = await storeRows();

      await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('already-confirmed');
      expect(await storeRows()).toEqual(before);
      await expectGraphScopedMetadata(
        `<${DKG}accessPolicy> "allowList" ; <${DKG}allowedPeer> "12D3KooWReader", "12D3KooWOtherReader"`,
      );
    });

    it('in a context graph that is no longer active, as with nothing staged', async () => {
      const { message } = await publishThenStageNewer();
      const before = await storeRows();
      const inactive = chainAtVersionOne(message, {}, { isContextGraphActiveOnChain: async () => false });

      await expect(reconcile(inactive, message)).resolves.toBe('already-confirmed');
      expect(await storeRows()).toEqual(before);
    });

    it('above a head left at an older version', async () => {
      const published = await publish();
      const { message } = published;
      // Verified Memory is at version 2, and the workspace names version 1.
      const merkleRoot = await replayThroughSync(published, '2', DRAFT_CONTENT);
      const before = await storeRows();
      const handler = chainAtVersionOne(message, { latestRoot: ethers.hexlify(merkleRoot), rootCount: 2n }, {
        getMerkleRootCount: async () => 2n,
        getLatestMerkleRoot: async () => merkleRoot,
      });

      await expect(reconcile(handler, message, { merkleRoot })).resolves.toBe('already-confirmed');
      expect(await storeRows()).toEqual(before);
    });

    it('and still promotes the staged version once the chain has it', async () => {
      const { message, vmGraph } = await publishThenStageNewer();
      await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('already-confirmed');

      // The update is found at a block far below the head the copy settled at:
      // a stamp moved by settling would make it look stale.
      const merkleRoot = rootOf(DRAFT_CONTENT, message);
      await expect(reconcile(makePublicReconcileHandler(message, {
        getMerkleRootCount: async () => 2n,
        getLatestMerkleRoot: async () => merkleRoot,
        getLatestMerkleRootAuthor: async () => AUTHOR,
      }), message, { merkleRoot, versionBlock: HEAD - 100 })).resolves.toBe('promoted');
      await expect(store.query(`ASK { GRAPH <${vmGraph}> { <urn:draft:one> ?p ?o } }`))
        .resolves.toMatchObject({ type: 'boolean', value: true });
      await expectGraphScopedMetadata(`<${DKG}assertionVersion> ${integer(2)}`);
    });

    it('so the watermark passes the record, and a restart does not visit it again', async () => {
      const { message } = await publishThenStageNewer();
      const handler = chainAtVersionOne(message);
      const visited: number[] = [];
      const persisted: number[] = [];
      const pass = (watermark: number) => {
        const state = createCursorState(watermark);
        return reconcileContextGraph({
          getKCCount: async () => 3,
          getHeadBlock: async () => undefined,
          reconcileOrdinal: async (_cg, _onChainCgId, ordinal) => {
            visited.push(ordinal);
            const settled = ordinal !== 0 || await reconcile(handler, message) === 'already-confirmed';
            return settled ? { status: 'already', blockNumber: 1 } : { status: 'pending' };
          },
          persistWatermark: (_cg, reached) => { persisted.push(reached); },
          confirmationDepth: 0,
          log: () => {},
        }, state, CG, 42n);
      };

      await pass(0);
      expect(persisted.at(-1)).toBe(3);

      visited.length = 0;
      await pass(persisted.at(-1)!);
      expect(visited).toEqual([]);
    });
  });

  // A share is published as it is: head and copy name the same version. The digest in the head
  // covers the text as it was sent, and this store gives such values back in another spelling.
  describe('of the version the head names', () => {
    const SENT = [
      { ...triple('urn:asset:one', ''), object: String.raw`"30 April \u2013 3 May"` },
      { ...triple('urn:asset:two', ''), object: '"007"^^<http://www.w3.org/2001/XMLSchema#integer>' },
    ];

    async function publishRespelled(subGraphName?: string) {
      const published = await stageGraph(undefined, subGraphName);
      const merkleRoot = await replayThroughSync(published, '1', SENT);
      await stageVersion(published, '1', SENT);
      const settle = (asked: Partial<GraphReconcileInput> = {}) => reconcile(
        chainAtVersionOne(published.message, { latestRoot: ethers.hexlify(merkleRoot) }, { getLatestMerkleRoot: async () => merkleRoot }),
        published.message, { merkleRoot, ...asked },
      );
      return { ...published, merkleRoot, settle };
    }

    it.each([undefined, 'named-scope'])('settles when the store spells the values in another way (sub-graph %s)', async (subGraphName) => {
      const { settle, vmGraph } = await publishRespelled(subGraphName);
      const respelled = await store.query(`SELECT ?o WHERE { GRAPH <${vmGraph}> { ?s ?p ?o } } ORDER BY ?s`);
      expect(respelled).toMatchObject({ bindings: [{ o: '"30 April – 3 May"' }, { o: integer(7) }] });
      const before = await storeRows();

      await expect(settle()).resolves.toBe('already-confirmed');
      expect(await storeRows()).toEqual(before);
    });

    it.each<[string, (published: Published) => Promise<unknown>]>([
      ['holds another value', async ({ vmGraph }) => {
        await store.deleteByPattern({ graph: vmGraph, subject: 'urn:asset:two' });
        await store.insert([{ ...SENT[1]!, object: integer(8), graph: vmGraph }]);
      }],
      ['lost a triple', ({ vmGraph }) => store.deleteByPattern({ graph: vmGraph, subject: 'urn:asset:one' })],
      ['was confirmed at another root', () => setMetadata('merkleRoot', `"${OTHER_ROOT}"`)],
      ['lies under another graph', () => setMetadata('assertionGraph', 'did:dkg:context-graph:elsewhere/_verifiable_memory/x/7')],
      ['lost the route to its sub-graph', () => setMetadata('authenticatedSubGraphName')],
      ['is routed to another sub-graph', () => setMetadata('authenticatedSubGraphName', '"elsewhere"')],
    ])('does not settle when the copy %s', async (_name, spoil) => {
      const published = await publishRespelled('named-scope');
      await spoil(published);
      await store.dropGraph(published.swmGraph);
      const before = await storeRows();

      await expect(published.settle({ subGraphName: 'named-scope' })).resolves.toBe('no-swm');
      expect(await storeRows()).toEqual(before);
    });

    it('does not settle at another root of the chain', async () => {
      const { settle } = await publishRespelled();
      await expect(settle({ merkleRoot: ethers.getBytes(OTHER_ROOT) })).resolves.toBe('no-swm');
    });
  });

  describe('leaves the KA unsettled', () => {
    it.each<[string, (published: Published) => Promise<unknown>]>([
      ['has no metadata', () => store.deleteByPattern({ graph: META, subject: UAL })],
      ['is only tentative', () => setMetadata('status', '"tentative"')],
      ['belongs to another batch', () => setMetadata('batchId', integer('8'))],
      ['names another context graph', () => setMetadata('contextGraph', OTHER_CONTEXT_GRAPH)],
      ['was confirmed at another root', () => setMetadata('merkleRoot', `"${OTHER_ROOT}"`)],
      ['names another version', () => setMetadata('assertionVersion', integer(3))],
      ['names another public count', () => setMetadata('publicTripleCount', integer(3))],
      ['names another private root', () => setMetadata('privateMerkleRoot', `"${OTHER_ROOT}"`)],
      ['lost the route to its sub-graph', () => setMetadata('authenticatedSubGraphName')],
      ['is routed to another sub-graph', () => setMetadata('authenticatedSubGraphName', '"elsewhere"')],
      ['is served with a wider policy than this node trusts', () => setMetadata('accessPolicy', '"public"')],
      ['lists a peer this node does not trust', () => setMetadata('allowedPeer', '"12D3KooWOther"')],
      ['names another publisher peer', () => setMetadata('publisherPeerId', '"12D3KooWOther"')],
      ['lost a triple', ({ vmGraph }) => store.deleteByPattern({ graph: vmGraph, subject: 'urn:asset:one' })],
      ['gained a triple', ({ vmGraph }) => store.insert([{ ...triple('urn:extra', 'extra'), graph: vmGraph }])],
      ['changed a triple', async ({ vmGraph }) => {
        await store.deleteByPattern({ graph: vmGraph, subject: 'urn:asset:one' });
        await store.insert([{ ...triple('urn:asset:one', 'changed'), graph: vmGraph }]);
      }],
      ['lost its content', ({ vmGraph }) => store.dropGraph(vmGraph)],
      ['has metadata in a second context graph of this node', async () => {
        await declareContextGraph(OTHER_CONTEXT_GRAPH);
        await store.insert([{
          subject: UAL, predicate: `${DKG}contentScopeVersion`, object: integer(2), graph: `${OTHER_CONTEXT_GRAPH}/_meta`,
        }]);
        await expect(new DKGQueryEngine(store).resolveKnowledgeAsset(UAL)).rejects.toThrow('ambiguous');
      }],
      ['is in a context graph this node has not declared', () => store.deleteByPattern({
        graph: META, subject: `did:dkg:context-graph:${CG}`,
      })],
      ['is found by queries in another context graph instead', async ({ vmGraph }) => {
        const elsewhere = (term: string) => term.replace(`did:dkg:context-graph:${CG}`, OTHER_CONTEXT_GRAPH);
        const mine = [...await copyMetadata(), ...PUBLISHED_CONTENT.map((quad) => ({ ...quad, graph: vmGraph }))];
        await store.deleteByPattern({ graph: META, subject: `did:dkg:context-graph:${CG}` });
        await declareContextGraph(OTHER_CONTEXT_GRAPH);
        await store.insert(mine.map((row) => ({ ...row, graph: elsewhere(row.graph), object: elsewhere(row.object) })));
        await expect(new DKGQueryEngine(store).resolveKnowledgeAsset(UAL)).resolves.toMatchObject({ contextGraphId: 'elsewhere' });
      }],
      ['has a trusted record that cannot be read', () => store.deleteByPattern({
        graph: LOCAL_TRUSTED_KA_CONTROLS_GRAPH, predicate: `${DKG}accessPolicy`,
      })],
    ])('when the copy %s', async (_name, spoil) => {
      // The caller names the sub-graph, so no lookup before the settlement reads this metadata.
      const published = await publishThenStageNewer({ subGraphName: 'named-scope' });
      const named = () => reconcile(chainAtVersionOne(published.message), published.message, { subGraphName: 'named-scope' });
      await expect(named()).resolves.toBe('already-confirmed');

      await spoil(published);
      const before = await storeRows();
      await expect(named()).resolves.toBe('no-swm');
      expect(await storeRows()).toEqual(before);
    });

    // The copy is intact, but this node has no trusted record that agrees with
    // its access controls. Sync counts such a copy as missing and writes it again.
    it.each<[string, (published: Published) => Promise<unknown>, Parameters<typeof publish>[0]]>([
      ['confirmed without a trusted record', async () => {}, { trusted: null }],
      ['confirmed with a wider policy than the share had', async () => {}, { accessPolicy: 'public', trusted: { accessPolicy: 'ownerOnly' } }],
      ['confirmed for other peers than the share had', async () => {}, {
        accessPolicy: 'allowList', allowedPeers: ['12D3KooWOther'], trusted: { allowedPeers: ['12D3KooWReader'] },
      }],
      // That lane does not know the publisher peer, and names itself instead.
      ['promoted by the reconcile itself', async ({ message, vmGraph }) => {
        await store.deleteByPattern({ graph: META, subject: UAL });
        await store.dropGraph(vmGraph);
        await expect(reconcile(makePublicReconcileHandler(message), message)).resolves.toBe('promoted');
      }, {}],
    ])('until sync has replayed a copy %s', async (_name, prepare, options) => {
      const published = await publish(options);
      await prepare(published);
      await stageVersion(published, '2', DRAFT_CONTENT);
      const settle = () => reconcile(chainAtVersionOne(published.message), published.message);
      await expect(settle()).resolves.toBe('no-swm');

      await replayThroughSync(published);
      await expect(settle()).resolves.toBe('already-confirmed');
    });

    it.each<[string, Partial<GraphReconcileInput>]>([
      ['of the KA id', { kaId: PACKED_KA_ID + 1n }],
      ['in the sub-graph', { subGraphName: 'named-scope' }],
    ])('when the copy is not the one %s asked for', async (_name, asked) => {
      const { message } = await publishThenStageNewer();
      const askChain = vi.fn(async () => {});
      await expect(resolveBelowHead(message, asked, askChain))
        .resolves.toEqual({ status: 'unsettled', reason: 'not the asset or version asked for' });
      expect(askChain).not.toHaveBeenCalled();
    });

    it('when an intact copy has not the root of the chain at the same version', async () => {
      const { message } = await publishThenStageNewer();
      // A reorg can leave other content at version 1.
      await expect(reconcile(chainAtVersionOne(message, { latestRoot: OTHER_ROOT }), message, {
        merkleRoot: ethers.getBytes(OTHER_ROOT),
      })).resolves.toBe('no-swm');
    });

    // Content A, then B, then A again: the root the pass read is that of
    // version 3, and the separate count comes from an endpoint at version 1.
    it.each<[string, Partial<ChainAdapter>]>([
      ['has only a separate version count', { readKnowledgeAssetVersionSnapshot: undefined }],
      ['has no view to give', { readKnowledgeAssetVersionSnapshot: async () => null }],
      ['fails to read its view', {
        readKnowledgeAssetVersionSnapshot: async () => { throw new Error('RPC unavailable'); },
      }],
    ])('when the chain adapter %s', async (_name, overrides) => {
      const { message } = await publishThenStageNewer();
      const before = await storeRows();

      await expect(reconcile(chainAtVersionOne(message, {}, overrides), message)).resolves.toBe('no-swm');
      expect(await storeRows()).toEqual(before);
    });

    it.each<[string, Partial<VersionView>]>([
      ['has a newer version of the same root', { rootCount: 3n }],
      ['is older than the oldest finalized block of the pass', { blockNumber: HEAD - 1 }],
    ])('when the chain view %s', async (_name, view) => {
      const { message } = await publishThenStageNewer();
      await expect(reconcile(chainAtVersionOne(message, view), message)).resolves.toBe('no-swm');
    });

    it('when the view disagrees with the publisher the pass read beside the root', async () => {
      const { message } = await publishThenStageNewer();
      // Version 2 kept the root and landed after the pass began. The pass read
      // its publisher; an endpoint that lags behind still shows version 1.
      await expect(reconcile(chainAtVersionOne(message), message, {
        publisherAddress: `0x${'33'.repeat(20)}`,
      })).resolves.toBe('no-swm');
    });

    it('when an update that kept root and publisher landed after the block the pass began at', async () => {
      const { message } = await publishThenStageNewer();
      // Version 2 landed at the next block, before the pass read root and publisher, so both reads fit
      // version 1 too. The view is coherent and not too old, and still shows version 1.
      const settle = (versionsAtHead: bigint) => reconcile(
        chainAtVersionOne(message, {}, { getMerkleRootCount: async () => versionsAtHead }), message,
      );
      await expect(settle(2n)).resolves.toBe('no-swm');
      // A lower count lags behind, or a reorg took the version back.
      await expect(settle(0n)).resolves.toBe('no-swm');
      // Without that update the copy is current, and settles below the unpublished draft.
      await expect(settle(1n)).resolves.toBe('already-confirmed');
    });

    // The content is read only if the metadata still matches after the chain's view.
    it.each<[string, (published: Published) => Promise<unknown>, boolean]>([
      ['is retracted', async ({ vmGraph }) => {
        await store.dropGraph(vmGraph);
        await store.deleteByPattern({ graph: META, subject: UAL });
      }, false],
      ['loses a triple', ({ vmGraph }) => store.deleteByPattern({ graph: vmGraph, subject: 'urn:asset:one' }), true],
      ['is confirmed at another version of the same root', () => setMetadata('assertionVersion', integer(3)), false],
      ['gets another access policy', () => setMetadata('accessPolicy', '"public"'), false],
      ['is bound to another context graph', () => setMetadata('contextGraph', OTHER_CONTEXT_GRAPH), false],
    ])('when the copy %s while the chain is asked', async (_name, change, readsContent) => {
      const published = await publishThenStageNewer();
      const { message } = published;
      const query = vi.spyOn(store, 'query');
      await expect(reconcile(chainAtVersionOne(message, {}, {}, () => change(published)), message))
        .resolves.toBe('no-swm');
      expect(query.mock.calls.some(([, options]) => options?.source === 'agent.durableSync.heldAssetContent'))
        .toBe(readsContent);
    });

    it('before it asks what sync holds, when queries find another version by then', async () => {
      const { message } = await publishThenStageNewer();
      await expect(resolveBelowHead(message, {}, () => setMetadata('assertionVersion', integer(3))))
        .resolves.toEqual({ status: 'unsettled', reason: 'not what queries find' });
    });

    it.each<[string, (published: Published) => Promise<Partial<GraphReconcileInput>>, string]>([
      ['of the version the head names', async () => {
        await setMetadata('accessPolicy', '"public"');
        return {};
      }, 'verified-vm-metadata-pending'],
      ['below the root the chain has now', async (published) => {
        await stageVersion(published, '2', DRAFT_CONTENT);
        return { merkleRoot: ethers.getBytes(OTHER_ROOT) };
      }, 'no-swm'],
    ])('from its metadata alone when the copy is %s', async (_name, prepare, outcome) => {
      const published = await publish();
      const { message } = published;
      const input = await prepare(published);
      const askChain = vi.fn(async () => {});
      const query = vi.spyOn(store, 'query');

      await expect(reconcile(chainAtVersionOne(message, {}, {
        getContextGraphAccessPolicy: async () => 1,
      }, askChain), message, input)).resolves.toBe(outcome);

      expect(askChain).not.toHaveBeenCalled();
      expect(query.mock.calls.map(([, options]) => options?.source))
        .not.toContain('agent.durableSync.heldAssetContent');
    });

    it('when the pass cannot tell how old the view may be', async () => {
      const { message } = await publishThenStageNewer();
      await expect(reconcile(chainAtVersionOne(message), message, { minFinalizedBlock: undefined })).resolves.toBe('no-swm');
    });

    it('when the head names the confirmed version and the two disagree', async () => {
      const { message } = await publish();
      // Coherent on its own, but not what the version 1 head says.
      await setMetadata('accessPolicy', '"public"');

      await expect(reconcile(chainAtVersionOne(message, {}, {
        getContextGraphAccessPolicy: async () => 1,
      }), message)).resolves.toBe('verified-vm-metadata-pending');
    });

    it('when the attempt fails for another reason than size, or was about evidence of the caller', async () => {
      const { message } = await publishThenStageNewer();
      const askChain = vi.fn(async () => {});
      const handler = chainAtVersionOne(message, {}, {}, askChain);
      await expect(reconcile(handler, message, {
        trustedAssertionEvidence: { ...trustedRecoveryEvidence(message), publicTripleCount: 100_001 },
      })).rejects.toMatchObject({ code: 'QUAD_COUNT_LIMIT_EXCEEDED' });

      const query = store.query.bind(store);
      vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
        if (options?.source === 'agent.finalization.verifyExactLayer') throw new Error('store unavailable');
        return query(sparql, options);
      });
      await expect(reconcile(handler, message)).rejects.toThrow('store unavailable');
      expect(askChain).not.toHaveBeenCalled();
    });

    it('when the caller has its own evidence for a version', async () => {
      const { message } = await publishThenStageNewer();
      const readVersion = vi.fn(async () => null);
      // Version 2 kept the root and its content is not here. "Confirmed" would
      // tell the recovery of version 2 that this node holds it.
      await expect(reconcile(chainAtVersionOne(message, {}, {
        readKnowledgeAssetVersionSnapshot: readVersion,
      }), message, {
        trustedAssertionEvidence: {
          ...trustedRecoveryEvidence(message), assertionVersion: '2', publicQuadsDigest: `sha256:${'0'.repeat(64)}`,
        },
      })).resolves.toBe('no-swm');
      expect(readVersion).not.toHaveBeenCalled();
    });
  });

  describe('agrees with the readers of the copy on this node', () => {
    /** A signed request from a peer that the copy's allow list names. */
    const readPrivateContent = async () => {
      const handler = new AccessHandler(store, new TypedEventBus());
      const requester = '12D3KooWReader';
      return new AccessClient({
        sendReliable: async (_peerId, _protocolId, payload) => ({
          delivered: true, attempts: 1, messageId: 'loopback',
          response: await handler.handler(
            payload, { toString: () => requester } as Parameters<AccessHandler['handler']>[1],
          ),
        }),
      }, await generateEd25519Keypair(), requester).requestAccess('12D3KooWPublisher', UAL);
    };

    /** What a peer offers sync for the version this node holds. */
    let servedByPeer: ReturnType<typeof parseGraphScopedDescriptor>;

    /** The function that each reader calls. It throws if it refuses the copy. */
    const readers: Record<string, () => Promise<unknown>> = {
      query: () => new DKGQueryEngine(store).resolveKnowledgeAsset(UAL),
      'private access': async () => {
        const { granted, verified, quads, rejectionReason } = await readPrivateContent();
        if (!granted) throw new Error(rejectionReason);
        if (!verified || JSON.stringify(quads) !== JSON.stringify(PRIVATE_CONTENT)) throw new Error('served other content');
      },
      catalog: async () => {
        const read = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId: CG, ual: UAL });
        if (read.state !== 'confirmed') throw new Error(read.state);
      },
      'sync responder': async () => {
        const { confirmedEntries } = await readGraphScopedVmManifest(store, CG, undefined, [UAL]);
        if (confirmedEntries.length !== 1) throw new Error('not listed');
      },
      'sync requester': async () => {
        const held = await readHeldGraphScopedAssets(store, { contextGraphId: CG, descriptors: [servedByPeer] });
        if (!held.has(UAL)) throw new Error('not held');
      },
    };

    // The caller names the sub-graph, so no lookup before the settlement has read this metadata.
    const settles = async (message: FinalizationMessageMsg) => await reconcile(
      chainAtVersionOne(message), message, { subGraphName: 'named-scope' },
    ) === 'already-confirmed';

    it('about any one field removed, replaced or doubled, except two', async () => {
      const { message } = await publishThenStageNewer({
        subGraphName: 'named-scope', accessPolicy: 'allowList', allowedPeers: ['12D3KooWReader', '12D3KooWPublisher'],
      });
      // As a replay leaves the copy: sync holds nothing that has an attribution.
      await store.deleteByPattern({ graph: META, subject: UAL, predicate: ATTRIBUTION });
      const stored = await copyMetadata();
      servedByPeer = parseGraphScopedDescriptor(UAL, stored);
      await new PrivateContentStore(store, graphManager)
        .replaceKnowledgeAssetPrivateTriples(CG, createGraphKnowledgeAssetScope(UAL, '1'), PRIVATE_CONTENT, 'named-scope');
      // Unchanged, the copy settles and every reader takes it.
      for (const read of Object.values(readers)) await read();
      await expect(settles(message)).resolves.toBe(true);

      const absent = [ATTRIBUTION, `${DKG}rootEntity`, `${DKG}partOf`];
      const others = ['""', '"other"', '"other"@en', 'urn:other', '"7"', integer(1), integer(3)];
      const settledAnyway: string[] = [];
      const settledWithout: string[] = [];
      const refusedAlone = new Set<string>();
      for (const predicate of new Set([...stored.map((row) => row.predicate), ...absent])) {
        const field = predicate.replace(/^.*[/#]/, '');
        const kept = stored.filter((row) => row.predicate === predicate).map((row) => row.object);
        for (const [form, objects] of [
          ['removed', []],
          ...others.map((other) => [other, [other]] as const),
          ...others.map((other) => [`and ${other}`, [...kept, other]] as const),
        ] as const) {
          await store.deleteByPattern({ graph: META, subject: UAL, predicate });
          await store.insert(objects.map((object) => ({ subject: UAL, predicate, object, graph: META })));
          const refusals: string[] = [];
          for (const [name, read] of Object.entries(readers)) {
            await read().catch((error: Error) => refusals.push(`${field} ${form}: ${name}: ${error.message}`));
          }
          if (await settles(message)) {
            settledAnyway.push(...refusals);
            if (objects.length === 0 && kept.length > 0) settledWithout.push(field);
          } else if (refusals.length === 0) refusedAlone.add(field);
        }
        await store.deleteByPattern({ graph: META, subject: UAL, predicate });
        await store.insert(stored.filter((row) => row.predicate === predicate));
      }
      // Two fields settle that a reader refuses. The number of private triples shows only against the private
      // content, which the settlement does not read. The attribution that publish and finalization store is
      // dropped by a replay, so sync alone refuses it.
      const wrongPrivateCount = (count: number, term: string) => [
        `privateTripleCount ${term}: private access: Private KA integrity check failed: metadata declares ${count} triples, found 1`,
        `privateTripleCount ${term}: sync requester: not held`,
      ];
      expect(settledAnyway).toEqual([
        ...wrongPrivateCount(7, '"7"'), ...wrongPrivateCount(3, integer(3)),
        ...[...others, ...others.map((other) => `and ${other}`)]
          .map((form) => `wasAttributedTo ${form}: sync requester: not held`),
      ]);
      // What no reader needs.
      expect(settledWithout.sort()).toEqual(['confirmationKind', 'materializedVersion', 'publishedAt', 'transactionHash']);
      // Readable, but not the batch that the reconcile asked for.
      expect([...refusedAlone]).toEqual(['batchId']);
    });
  });

  it('answers evidence for the confirmed version as stale while the head names a newer one', async () => {
    const { message } = await publishThenStageNewer();
    // The recovery that brings the evidence must leave the newer version's lifecycle alone.
    await expect(reconcile(chainAtVersionOne(message), message, {
      trustedAssertionEvidence: trustedRecoveryEvidence(message),
    })).resolves.toBe('stale-target');
    await expect(resolveKnowledgeAssetWorkspaceHead({
      store, graphManager, contextGraphId: CG, kaUal: UAL,
    })).resolves.toMatchObject({ assertionVersion: '2' });
  });

  it('answers an exact fetch by the version it asked for, from a view no older than its own', async () => {
    const { message } = await publishThenStageNewer();
    const versionSnapshot = {
      latestRoot: message.kcMerkleRoot, rootCount: 1n, latestAuthor: AUTHOR, latestPublisher: PUBLISHER, blockNumber: HEAD,
    };
    const exact = (assertionVersion: bigint, blockNumber: number) => (
      chainAtVersionOne(message, { blockNumber }).handleExactChainReconciledKC(
        graphReconcileInput(message, { assertionVersion, versionBlock: HEAD, versionSnapshot, minFinalizedBlock: HEAD }),
        createOperationContext('system'),
      )
    );

    await expect(exact(1n, HEAD)).resolves.toBe('already-confirmed');
    await expect(exact(1n, HEAD - 1)).resolves.toBe('no-swm');
    await expect(exact(2n, HEAD)).resolves.toBe('no-swm');
  });

  it('ends with its caller', async () => {
    const { message } = await publishThenStageNewer();
    const caller = new AbortController();
    let readCancelled: boolean | undefined;
    // The adapter answers a cancelled read like an unavailable one.
    const handler = chainAtVersionOne(message, {}, {
      readKnowledgeAssetVersionSnapshot: async (_kaId, options) => {
        caller.abort(new Error('caller left'));
        readCancelled = options?.signal?.aborted;
        return null;
      },
    });

    await expect(reconcile(handler, message, { signal: caller.signal })).rejects.toThrow('caller left');
    expect(readCancelled).toBe(true);
  });
});
