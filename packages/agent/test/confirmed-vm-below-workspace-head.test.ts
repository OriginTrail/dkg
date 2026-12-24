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
  decodeAccessResponse,
  encodeAccessRequest,
  encodeFinalizationMessage,
  type FinalizationMessageMsg,
} from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import {
  AccessHandler,
  computeFlatKCRootV10,
  computePrivateRootV10,
  parseStoredGraphKnowledgeAssetMetadataEnvelope,
  readConfirmedGraphKnowledgeAssetMetadataEnvelope,
  resolveKnowledgeAssetWorkspaceHead,
} from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { reconcileContextGraph } from '../src/chain-reconciler.js';
import { FinalizationHandler } from '../src/finalization-handler.js';
import { createCursorState } from '../src/reconcile-cursor.js';
import { readGraphScopedVmManifest } from '../src/sync/responder/exact-graph-reader.js';
import {
  AUTHOR,
  CG,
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

type Published = Awaited<ReturnType<GraphFinalizationFixture['stageGraph']>>;
type VersionView = NonNullable<Awaited<ReturnType<NonNullable<ChainAdapter['readKnowledgeAssetVersionSnapshot']>>>>;
type AccessPolicy = 'public' | 'ownerOnly' | 'allowList';

const META = `did:dkg:context-graph:${CG}/_meta`;
const DKG = 'http://dkg.io/ontology/';
const OTHER_ROOT = `0x${'5a'.repeat(32)}`;
const OTHER_CONTEXT_GRAPH = 'did:dkg:context-graph:elsewhere';
/** The chain head a reconcile pass starts from. */
const HEAD = 500;

const integer = (value: number | string) => `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
const triple = (subject: string, value: string): Quad => (
  { subject, predicate: 'urn:predicate:value', object: `"${value}"`, graph: '' }
);
const PUBLISHED_CONTENT = [triple('urn:asset:one', 'one'), triple('urn:asset:two', 'two')];
const DRAFT_CONTENT = [triple('urn:draft:one', 'draft'), triple('urn:draft:two', 'draft-two')];

describe('confirmed VM below a workspace head of another version', () => {
  let store: GraphFinalizationFixture['store'];
  let graphManager: GraphFinalizationFixture['graphManager'];
  let stageGraph: GraphFinalizationFixture['stageGraph'];
  let makePublicReconcileHandler: GraphFinalizationFixture['makePublicReconcileHandler'];
  let expectGraphScopedMetadata: GraphFinalizationFixture['expectGraphScopedMetadata'];

  beforeEach(() => {
    ({
      store, graphManager, stageGraph, makePublicReconcileHandler, expectGraphScopedMetadata,
    } = createGraphFinalizationFixture());
  });

  /** Every row in the store, so a test can show that nothing was written. */
  async function storeRows(): Promise<string[]> {
    const rows = await store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }');
    if (rows.type !== 'bindings') throw new Error('expected store rows');
    return rows.bindings.map((row) => JSON.stringify([row['g'], row['s'], row['p'], row['o']])).sort();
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

  /** Version 1 confirmed in Verified Memory from its finalization message. */
  async function publish({ subGraphName, ...access }: {
    subGraphName?: string;
    accessPolicy?: AccessPolicy;
    allowedPeers?: string[];
  } = {}): Promise<Published> {
    const published = await stageGraph(undefined, subGraphName);
    await new FinalizationHandler(store, legacyFinalizationChain())
      .handleFinalizationMessage(encodeFinalizationMessage({ ...published.message, ...access }), CG, '12D3KooWPublisher');
    return published;
  }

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
      getFinalityConfirmations: () => 1,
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
    versionBlock: HEAD, blockFloor: { kind: 'observed-head', blockNumber: HEAD }, ...overrides,
  });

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

    it('confirmed before metadata named an access policy', async () => {
      const { message } = await publishThenStageNewer();
      await setMetadata('accessPolicy');
      const before = await storeRows();

      await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('already-confirmed');
      expect(await storeRows()).toEqual(before);
    });

    it('above a head left at an older version', async () => {
      const published = await publishThenStageNewer();
      const { message } = published;
      const merkleRoot = rootOf(DRAFT_CONTENT, message);
      const handler = chainAtVersionOne(message, { latestRoot: ethers.hexlify(merkleRoot), rootCount: 2n }, {
        getMerkleRootCount: async () => 2n,
        getLatestMerkleRoot: async () => merkleRoot,
      });
      await expect(reconcile(handler, message, { merkleRoot })).resolves.toBe('promoted');

      // Verified Memory is at version 2, and the workspace names version 1 again.
      await stageVersion(published, '1', PUBLISHED_CONTENT);
      const before = await storeRows();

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

  describe('leaves the KA unsettled', () => {
    it.each<[string, (published: Published) => Promise<unknown>]>([
      ['has no metadata', () => store.deleteByPattern({ graph: META, subject: UAL })],
      ['is only tentative', () => setMetadata('status', '"tentative"')],
      ['belongs to another batch', () => setMetadata('batchId', integer('8'))],
      ['names another KA', () => setMetadata('kaUal', `did:dkg:otp:20430/${AUTHOR}/8`)],
      ['names another graph', () => setMetadata('assertionGraph', 'urn:other:graph')],
      ['names no context graph', () => setMetadata('contextGraph')],
      ['names two context graphs', () => setMetadata('contextGraph', `did:dkg:context-graph:${CG}`, OTHER_CONTEXT_GRAPH)],
      ['belongs to a sub-graph', () => setMetadata('subGraphName', '"elsewhere"')],
      ['was confirmed at another root', () => setMetadata('merkleRoot', `"${OTHER_ROOT}"`)],
      ['names another version', () => setMetadata('assertionVersion', integer(3))],
      ['names another public count', () => setMetadata('publicTripleCount', integer(3))],
      ['names another private root', () => setMetadata('privateMerkleRoot', `"${OTHER_ROOT}"`)],
      ['has two access policies', () => setMetadata('accessPolicy', '"ownerOnly"', '"public"')],
      ['has an unknown access policy', () => setMetadata('accessPolicy', '"everyone"')],
      ['has an allow list that names nobody', () => setMetadata('accessPolicy', '"allowList"')],
      ['has an allow list with an empty peer', async () => {
        await setMetadata('accessPolicy', '"allowList"');
        await setMetadata('allowedPeer', '""');
      }],
      ['has an allow list with a peer that is no string', async () => {
        await setMetadata('accessPolicy', '"allowList"');
        await setMetadata('allowedPeer', '"12D3KooWReader"', 'urn:peer:12D3KooWOther');
      }],
      ['lists peers without an allow-list policy', () => setMetadata('allowedPeer', '"12D3KooWOther"')],
      ['lists peers but names no access policy', async () => {
        await setMetadata('accessPolicy');
        await setMetadata('allowedPeer', '"12D3KooWOther"');
      }],
      ['lost a triple', ({ vmGraph }) => store.deleteByPattern({ graph: vmGraph, subject: 'urn:asset:one' })],
      ['gained a triple', ({ vmGraph }) => store.insert([{ ...triple('urn:extra', 'extra'), graph: vmGraph }])],
      ['changed a triple', async ({ vmGraph }) => {
        await store.deleteByPattern({ graph: vmGraph, subject: 'urn:asset:one' });
        await store.insert([{ ...triple('urn:asset:one', 'changed'), graph: vmGraph }]);
      }],
      ['lost its content', ({ vmGraph }) => store.dropGraph(vmGraph)],
    ])('when the copy %s', async (_name, spoil) => {
      const published = await publishThenStageNewer();
      const handler = chainAtVersionOne(published.message);
      await expect(reconcile(handler, published.message)).resolves.toBe('already-confirmed');

      await spoil(published);
      const before = await storeRows();
      await expect(reconcile(handler, published.message)).resolves.toBe('no-swm');
      expect(await storeRows()).toEqual(before);
    });

    // A caller that names the sub-graph skips the lookup that would refuse such metadata.
    it('when the copy names another context graph, in a sub-graph the caller names', async () => {
      const { message } = await publishThenStageNewer({ subGraphName: 'named-scope' });
      const named = () => reconcile(chainAtVersionOne(message), message, { subGraphName: 'named-scope' });
      await expect(named()).resolves.toBe('already-confirmed');

      await setMetadata('contextGraph', OTHER_CONTEXT_GRAPH);
      const before = await storeRows();
      await expect(named()).resolves.toBe('no-swm');
      expect(await storeRows()).toEqual(before);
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
      ['is older than the head the pass started from', { blockNumber: HEAD - 1 }],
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

    // The content is read only if the metadata still matches after the chain's view.
    it.each<[string, (published: Published) => Promise<unknown>, boolean]>([
      ['is retracted', async ({ vmGraph }) => {
        await store.dropGraph(vmGraph);
        await store.deleteByPattern({ graph: META, subject: UAL });
      }, false],
      ['loses a triple', ({ vmGraph }) => store.deleteByPattern({ graph: vmGraph, subject: 'urn:asset:one' }), true],
      ['is confirmed at another version of the same root', () => setMetadata('assertionVersion', integer(3)), false],
      ['gets a damaged access state', () => setMetadata('accessPolicy', '"everyone"'), false],
      ['is bound to another context graph', () => setMetadata('contextGraph', OTHER_CONTEXT_GRAPH), false],
    ])('when the copy %s while the chain is asked', async (_name, change, readsContent) => {
      const published = await publishThenStageNewer();
      const { message } = published;
      const query = vi.spyOn(store, 'query');
      await expect(reconcile(chainAtVersionOne(message, {}, {}, () => change(published)), message))
        .resolves.toBe('no-swm');
      expect(query.mock.calls.some(([, options]) => options?.source === 'agent.finalization.resolveConfirmedGraphScopedVm'))
        .toBe(readsContent);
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
      ['stored with an unknown access policy', async (published: Published) => {
        await stageVersion(published, '2', DRAFT_CONTENT);
        await setMetadata('accessPolicy', '"unknown"');
        return {};
      }, 'no-swm'],
      ['bound to another context graph', async (published: Published) => {
        await stageVersion(published, '2', DRAFT_CONTENT);
        await setMetadata('contextGraph', OTHER_CONTEXT_GRAPH);
        return {};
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
        .not.toContain('agent.finalization.resolveConfirmedGraphScopedVm');
    });

    it('when the pass knows no chain head to hold the view to', async () => {
      const { message } = await publishThenStageNewer();
      await expect(reconcile(chainAtVersionOne(message), message, { blockFloor: undefined })).resolves.toBe('no-swm');
    });

    it('when the head names the confirmed version and the two disagree', async () => {
      const { message } = await publish();
      // Coherent on its own, but not what the version 1 head says.
      await setMetadata('accessPolicy', '"public"');

      await expect(reconcile(chainAtVersionOne(message, {}, {
        getContextGraphAccessPolicy: async () => 1,
      }), message)).resolves.toBe('verified-vm-metadata-pending');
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

  describe('settles no copy whose metadata a reader on this node refuses', () => {
    /** Queries and private access look only at the metadata of a declared context graph. */
    const declareContextGraph = () => store.insert([{
      subject: `did:dkg:context-graph:${CG}`,
      predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
      object: 'https://dkg.network/ontology#ContextGraph',
      graph: META,
    }]);

    async function copyMetadata(): Promise<Quad[]> {
      const rows = await store.query(`SELECT ?p ?o WHERE { GRAPH <${META}> { <${UAL}> ?p ?o } }`);
      if (rows.type !== 'bindings') throw new Error('expected metadata rows');
      return rows.bindings.map((row) => ({ subject: UAL, predicate: row['p']!, object: row['o']!, graph: META }));
    }

    const privateAccessRefusal = async () => decodeAccessResponse(await new AccessHandler(store, new TypedEventBus()).handler(
      encodeAccessRequest({
        kaUal: UAL, requesterPeerId: '12D3KooWPublisher', paymentProof: new Uint8Array(), requesterSignature: new Uint8Array(),
      }),
      { toString: () => '12D3KooWPublisher' } as Parameters<AccessHandler['handler']>[1],
    )).rejectionReason;

    /** Each reader throws if it refuses the metadata of the copy. */
    const readers: Record<string, () => Promise<unknown>> = {
      query: () => new DKGQueryEngine(store).resolveKnowledgeAsset(UAL),
      'private access': async () => {
        const reason = await privateAccessRefusal();
        // Any other denial is about this requester, not about the metadata.
        if (!reason.startsWith('Access denied: ') || reason.includes('invalid')) throw new Error(reason);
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
        const read = parseStoredGraphKnowledgeAssetMetadataEnvelope(await copyMetadata(), { contextGraphId: CG, ual: UAL });
        if (read.state !== 'confirmed') throw new Error(read.state);
      },
    };

    // The caller names the sub-graph, so no lookup before the settlement has read this metadata.
    const settles = async (message: FinalizationMessageMsg) => await reconcile(
      chainAtVersionOne(message), message, { subGraphName: 'named-scope' },
    ) === 'already-confirmed';

    it('for two publisher identities, which queries and private access refuse', async () => {
      const { message } = await publishThenStageNewer({ subGraphName: 'named-scope' });
      await declareContextGraph();
      await expect(settles(message)).resolves.toBe(true);
      await expect(privateAccessRefusal()).resolves.toContain('signature required');

      await setMetadata('publisherPeerId', '"12D3KooWPublisher"', '"12D3KooWOther"');

      await expect(readers.query!()).rejects.toThrow('ambiguous publisherPeerId metadata');
      await expect(privateAccessRefusal()).resolves.toContain('ambiguous publisherPeerId metadata');
      await expect(settles(message)).resolves.toBe(false);
    });

    it('for any one field removed, replaced or doubled, and refuses no other readable copy', async () => {
      const { message } = await publishThenStageNewer({ subGraphName: 'named-scope' });
      await declareContextGraph();
      const stored = await copyMetadata();
      const absent = ['allowedPeer', 'rootEntity', 'partOf'].map((field) => `${DKG}${field}`);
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
      expect(settledAnyway).toEqual([]);
      // Older and synced copies lack some of these, and no metadata parser needs them.
      expect(settledWithout.sort()).toEqual([
        'accessPolicy', 'authenticatedSubGraphName', 'confirmationKind', 'materializedVersion',
        'publishedAt', 'publisherPeerId', 'transactionHash', 'wasAttributedTo',
      ]);
      // Readable, but not what the chain records, or peers beside a policy that is no allow list.
      expect([...refusedAlone]).toEqual(['assertionVersion', 'batchId', 'allowedPeer']);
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

  it('allows a pass the confirmations its view waits for', async () => {
    const { message } = await publishThenStageNewer();
    const at = (blockNumber: number) => reconcile(
      chainAtVersionOne(message, { blockNumber }, { getFinalityConfirmations: () => 3 }), message,
    );

    await expect(at(HEAD - 2)).resolves.toBe('already-confirmed');
    await expect(at(HEAD - 3)).resolves.toBe('no-swm');
  });

  it('answers an exact fetch by the version it asked for, from a view no older than its own', async () => {
    const { message } = await publishThenStageNewer();
    // The snapshot an exact fetch brings was read below the confirmations already.
    const versionSnapshot = {
      latestRoot: message.kcMerkleRoot, rootCount: 1n, latestAuthor: AUTHOR, latestPublisher: PUBLISHER, blockNumber: HEAD,
    };
    const exact = (assertionVersion: bigint, blockNumber: number) => (
      chainAtVersionOne(message, { blockNumber }, { getFinalityConfirmations: () => 3 }).handleExactChainReconciledKC(
        graphReconcileInput(message, {
          assertionVersion, versionBlock: HEAD, versionSnapshot,
          blockFloor: { kind: 'finalized-observation', blockNumber: HEAD },
        }),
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
