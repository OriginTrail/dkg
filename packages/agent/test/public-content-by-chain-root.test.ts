// SPDX-License-Identifier: Apache-2.0
/**
 * A public share whose rows give the Merkle root of the chain, but not the
 * fingerprint that its workspace head records: the store of this node spells a
 * value in its own way. Every node with such a store refused the share for that,
 * so these nodes had no confirmed copy to send each other either.
 */
import { ethers } from 'ethers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createGraphKnowledgeAssetScope, type FinalizationMessageMsg } from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import {
  computeFlatKCRootV10,
  computePrivateRootV10,
  generateGraphKnowledgeAssetMetadata,
  replaceLocallyTrustedKnowledgeAssetControls,
  resolveKnowledgeAssetWorkspaceHead,
  withMaterializationLock,
  workspacePublicQuadsDigest,
  type KnowledgeAssetWorkspaceHead,
} from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { FinalizationHandler } from '../src/finalization-handler.js';
import { findPublicContentByChainRoot } from '../src/public-content-by-chain-root.js';
import { reconcileFinalizedSwmTwinFromProjection } from '../src/sync/requester/finalized-swm-twin-reconciliation.js';
import {
  AUTHOR,
  CG,
  PACKED_KA_ID,
  PUBLISHER,
  UAL,
  createGraphFinalizationFixture,
  legacyFinalizationChain,
  reconcileGraphScoped,
  type GraphFinalizationFixture,
  type GraphReconcileInput,
} from './_helpers/graph-finalization-fixture.js';
import {
  knowledgeAssetSharedMemoryGraph,
  knowledgeAssetVerifiedMemoryGraph,
  stageKnowledgeAssetInSharedMemory,
  type StagedKnowledgeAssetSeal,
} from './_helpers/staged-knowledge-asset.js';
import { storeKnowledgeAssetThroughSync } from './_helpers/synced-knowledge-asset.js';

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const DKG = 'http://dkg.io/ontology/';
const META = `did:dkg:context-graph:${CG}/_meta`;
const OTHER_ROOT = ethers.getBytes(`0x${'5a'.repeat(32)}`);
const TX_HASH = `0x${'ab'.repeat(32)}`;
const HEAD = 500;
const SCOPE = createGraphKnowledgeAssetScope(UAL, '1');
const SECOND = createGraphKnowledgeAssetScope(UAL, '2');

const fact = (subject: string, object: string): Quad => ({ subject, predicate: 'urn:predicate:value', object, graph: '' });
const PRIVATE_PART = { privateMerkleRoot: computePrivateRootV10([fact('urn:event:secret', '"hidden"')]), privateTripleCount: 1 };
/** Every store drops the zero at the end. */
const PRICE = fact('urn:event:price', `"1.10"^^<${XSD}decimal>`);
/** One store drops the zeros after the seconds, another one adds them. */
const DATED = [
  fact('urn:event:one', `"2026-07-20T16:18:24.000Z"^^<${XSD}dateTime>`),
  fact('urn:event:two', '"plain"'),
  PRICE,
];

describe('public content with the root of the chain, under a head with another fingerprint', () => {
  let store: GraphFinalizationFixture['store'];
  let graphManager: GraphFinalizationFixture['graphManager'];
  let makePublicReconcileHandler: GraphFinalizationFixture['makePublicReconcileHandler'];
  let expectGraphScopedMetadata: GraphFinalizationFixture['expectGraphScopedMetadata'];

  beforeEach(async () => {
    ({ store, graphManager, makePublicReconcileHandler, expectGraphScopedMetadata } = createGraphFinalizationFixture());
    await store.insert([{
      subject: `did:dkg:context-graph:${CG}`,
      predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
      object: 'https://dkg.network/ontology#ContextGraph',
      graph: META,
    }]);
  });

  async function rowsOf(graph?: string): Promise<string[]> {
    const rows = await store.query(`SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } ${graph ? `FILTER(?g = <${graph}>)` : ''} }`);
    if (rows.type !== 'bindings') throw new Error('expected rows');
    return rows.bindings.map((row) => JSON.stringify([graph ? '' : row['g'], row['s'], row['p'], row['o']])).sort();
  }

  /** The share as a peer sent it. Its record keeps the fingerprint of the rows as they came, not as the store has them. */
  async function share(
    content: Quad[] = DATED,
    { subGraphName, scope = SCOPE, ...seal }: StagedKnowledgeAssetSeal & { subGraphName?: string; scope?: typeof SCOPE } = {},
  ) {
    await stageKnowledgeAssetInSharedMemory({
      store, contextGraphId: CG, scope, triples: content, shareOperationId: 'share-from-a-peer',
      publisherPeerId: '12D3KooWPublisher', accessPolicy: 'public', subGraphName, ...seal,
    });
    const swmGraph = knowledgeAssetSharedMemoryGraph(CG, scope, subGraphName);
    const vmGraph = knowledgeAssetVerifiedMemoryGraph(CG, scope, subGraphName);
    const head = await resolveKnowledgeAssetWorkspaceHead({ store, graphManager, contextGraphId: CG, kaUal: UAL, subGraphName });
    const stored = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${swmGraph}> { ?s ?p ?o } }`);
    if (stored.type !== 'bindings') throw new Error('expected rows');
    expect(head?.publicQuadsDigest).not.toBe(workspacePublicQuadsDigest(
      stored.bindings.map((row) => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph: '' })),
    ));
    const kcMerkleRoot = computeFlatKCRootV10(content, seal.privateMerkleRoot ? [seal.privateMerkleRoot] : []);
    return { swmGraph, vmGraph, message: { kcMerkleRoot, batchId: PACKED_KA_ID } as FinalizationMessageMsg };
  }

  /** The confirmed copy of a version, with the transaction and the access controls that a publish of this node records. */
  async function confirmWithTransaction(content: Quad[], merkleRoot: Uint8Array): Promise<string> {
    const vmGraph = knowledgeAssetVerifiedMemoryGraph(CG, SCOPE);
    const metadata = generateGraphKnowledgeAssetMetadata({
      ual: UAL, contextGraphId: CG, merkleRoot, assertionGraph: vmGraph, assertionVersion: '1',
      publicTripleCount: content.length, privateTripleCount: 0, accessPolicy: 'public', publisherPeerId: '12D3KooWPublisher', timestamp: new Date(0),
    }, { status: 'confirmed', confirmation: { kind: 'transaction', provenance: {
      txHash: TX_HASH, blockNumber: 1, blockTimestamp: 1, publisherAddress: PUBLISHER, batchId: PACKED_KA_ID, chainId: 'legacy:1',
    } } } as Parameters<typeof generateGraphKnowledgeAssetMetadata>[1]);
    await replaceLocallyTrustedKnowledgeAssetControls(store, UAL, metadata);
    await store.insert([...content.map((row) => ({ ...row, graph: vmGraph })), ...metadata]);
    return vmGraph;
  }

  /** The public graph on a chain that has this many versions of the KA, with every read the pass can ask for. */
  const chainAt = (rootCount: bigint, message: FinalizationMessageMsg, overrides: Partial<ChainAdapter> = {}) => (
    makePublicReconcileHandler(message, {
      getMerkleRootCount: async () => rootCount,
      getLatestMerkleRootAuthor: async () => AUTHOR,
      readKnowledgeAssetVersionSnapshot: async () => ({
        latestRoot: ethers.hexlify(message.kcMerkleRoot), rootCount, latestAuthor: AUTHOR, latestPublisher: PUBLISHER, blockNumber: HEAD,
      }),
      ...overrides,
    })
  );
  const chainAtVersionOne = (message: FinalizationMessageMsg, overrides?: Partial<ChainAdapter>) => chainAt(1n, message, overrides);
  const reconcile = (handler: FinalizationHandler, message: FinalizationMessageMsg, asked: Partial<GraphReconcileInput> = {}) => (
    reconcileGraphScoped(handler, message, { versionBlock: HEAD, minFinalizedBlock: HEAD, ...asked })
  );

  describe('becomes the confirmed copy', () => {
    it.each<[string, Quad[]]>([
      ['a date with zeros after the seconds', DATED],
      ['a date with a zero at the end of its milliseconds', [fact('urn:event:one', `"2026-07-20T16:18:24.120Z"^^<${XSD}dateTime>`), PRICE]],
      ['a decimal with a zero at the end', [fact('urn:item:one', `"1.10"^^<${XSD}decimal>`)]],
      ['a number with a zero in front', [fact('urn:item:one', `"01"^^<${XSD}integer>`)]],
      ['a yes or no written as a digit', [fact('urn:item:one', `"1"^^<${XSD}boolean>`)]],
      ['escaped text', [fact('urn:item:one', String.raw`"caf\u00E9"`)]],
    ])('with %s', async (_name, content) => {
      const { message, swmGraph, vmGraph } = await share(content);
      const shared = await rowsOf(swmGraph);

      await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('promoted');

      expect(await rowsOf(vmGraph)).toEqual(shared);
      expect(await rowsOf(swmGraph)).toEqual(shared);
      await expectGraphScopedMetadata(`
        <${DKG}status> "confirmed" ;
        <${DKG}accessPolicy> "public" ;
        <${DKG}publisherPeerId> "chain-finalized-reconcile-v1" ;
        <${DKG}confirmationKind> "finalized-materialization" ;
        <${DKG}materializedVersion> "${HEAD}:0" .
        FILTER NOT EXISTS { <${UAL}> <${DKG}transactionHash> ?tx }
      `);
    });

    it.each<[string, { subGraphName?: string }, Partial<GraphReconcileInput>]>([
      ['in a sub-graph', { subGraphName: 'named-scope' }, { subGraphName: 'named-scope' }],
      ['for a caller that asks for this version', {}, { assertionVersion: 1n }],
    ])('%s', async (_name, scope, asked) => {
      const { message, swmGraph, vmGraph } = await share(DATED, scope);
      await expect(reconcile(chainAtVersionOne(message), message, asked)).resolves.toBe('promoted');
      expect(await rowsOf(vmGraph)).toEqual(await rowsOf(swmGraph));
    });

    it('once: another pass at this block finds it confirmed, and writes nothing', async () => {
      const { message } = await share();
      await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('promoted');
      const before = await rowsOf();

      await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('already-confirmed');
      expect(await rowsOf()).toEqual(before);

      // Also once a peer has sent its copy over it, which leaves no access controls of this node.
      await storeKnowledgeAssetThroughSync({ store, contextGraphId: CG, scope: SCOPE, triples: DATED });
      const replayed = await rowsOf();
      await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('already-confirmed');
      expect(await rowsOf()).toEqual(replayed);
    });

    it('in place of the confirmed copy of the version before', async () => {
      const first = [fact('urn:event:one', '"the first version"'), fact('urn:event:two', '"plain"')];
      await confirmWithTransaction(first, computeFlatKCRootV10(first, []));
      const { message, swmGraph, vmGraph } = await share(DATED, { scope: SECOND });

      await expect(reconcile(chainAt(2n, message), message)).resolves.toBe('promoted');
      expect(await rowsOf(vmGraph)).toEqual(await rowsOf(swmGraph));
      await expectGraphScopedMetadata(`
        <${DKG}status> "confirmed" ;
        <${DKG}assertionVersion> "2"^^<${XSD}integer> ;
        <${DKG}confirmationKind> "finalized-materialization" .
        FILTER NOT EXISTS { <${UAL}> <${DKG}transactionHash> ?tx }
      `);
      const before = await rowsOf();
      await expect(reconcile(chainAt(2n, message), message)).resolves.toBe('already-confirmed');
      expect(await rowsOf()).toEqual(before);
    });

    it('and leaves the share to the usual clean-up, which keeps it for its fingerprint', async () => {
      const { message, swmGraph } = await share();
      const shared = await rowsOf(swmGraph);
      const retire = vi.fn(async () => {});
      const outcomes: string[] = [];
      const handler = new FinalizationHandler(store, legacyFinalizationChain(4, {
        isContextGraphActiveOnChain: async () => true,
        getContextGraphAccessPolicy: async () => 0,
        getMerkleRootCount: async () => 1n,
        getLatestMerkleRoot: async () => message.kcMerkleRoot,
      }), {
        reconcileConfirmedGraphScopedSwmTwin: async (evidence) => {
          outcomes.push(await reconcileFinalizedSwmTwinFromProjection({ store, writeLocks: new Map(), evidence, retire }));
        },
      });
      (handler as unknown as { verifyChainCgBinding: () => Promise<boolean> }).verifyChainCgBinding = async () => true;

      await expect(reconcile(handler, message)).resolves.toBe('promoted');
      expect(outcomes).toEqual(['swm-commitment-mismatch']);
      expect(retire).not.toHaveBeenCalled();
      expect(await rowsOf(swmGraph)).toEqual(shared);
    });
  });

  it('is not looked for when the share fits its head, so the chain is asked once', async () => {
    const content = [fact('urn:event:one', '"plain"')];
    await stageKnowledgeAssetInSharedMemory({
      store, contextGraphId: CG, scope: SCOPE, triples: content, shareOperationId: 'share-from-a-peer',
      publisherPeerId: '12D3KooWPublisher', accessPolicy: 'public',
    });
    const message = { kcMerkleRoot: computeFlatKCRootV10(content, []), batchId: PACKED_KA_ID } as FinalizationMessageMsg;
    const getContextGraphAccessPolicy = vi.fn(async () => 1);
    await expect(reconcile(chainAtVersionOne(message, { getContextGraphAccessPolicy }), message)).resolves.toBe('verified-vm-metadata-pending');
    expect(getContextGraphAccessPolicy).toHaveBeenCalledTimes(1);
  });

  describe('stays a share', () => {
    const unavailable = async () => { throw new Error('RPC unavailable'); };

    it.each<[string, Partial<ChainAdapter>]>([
      ['the context graph is not public', { getContextGraphAccessPolicy: async () => 1 }],
      ['the context graph is no longer active', { isContextGraphActiveOnChain: async () => false }],
      ['the chain has a newer version of the same root', { getMerkleRootCount: async () => 2n }],
      ['the chain has another root by now', { getLatestMerkleRoot: async () => OTHER_ROOT }],
      ['the chain gives no answer', { getContextGraphAccessPolicy: unavailable }],
      ['the adapter cannot ask for the policy', { getContextGraphAccessPolicy: undefined }],
    ])('when %s', async (_name, overrides) => {
      const { message } = await share();
      const before = await rowsOf();
      await expect(reconcile(chainAtVersionOne(message, overrides), message)).resolves.toBe('no-swm');
      expect(await rowsOf()).toEqual(before);
    });

    it.each<[string, (graph: string) => Promise<unknown>]>([
      ['a row is missing', (graph) => store.deleteByPattern({ graph, subject: 'urn:event:two' })],
      ['a row is too many', (graph) => store.insert([{ ...fact('urn:event:three', '"more"'), graph }])],
      ['a row is another one', async (graph) => {
        await store.deleteByPattern({ graph, subject: 'urn:event:two' });
        await store.insert([{ ...fact('urn:event:two', '"changed"'), graph }]);
      }],
    ])('when %s, without asking the chain', async (_name, change) => {
      const { message, swmGraph } = await share();
      await change(swmGraph);
      const before = await rowsOf();
      const askChain = vi.fn(async () => true);
      await expect(reconcile(chainAtVersionOne(message, { isContextGraphActiveOnChain: askChain }), message)).resolves.toBe('no-swm');
      expect(askChain).not.toHaveBeenCalled();
      expect(await rowsOf()).toEqual(before);
    });

    it.each<[string, StagedKnowledgeAssetSeal, Uint8Array?]>([
      ['has private content too', PRIVATE_PART],
      ['names private content that the root of the chain does not cover', PRIVATE_PART, computeFlatKCRootV10(DATED, [])],
      ['was shared for its owner only', { accessPolicy: 'ownerOnly' }],
    ])('when the KA %s', async (_name, seal, kcMerkleRoot) => {
      const shared = await share(DATED, seal);
      const message = { ...shared.message, ...(kcMerkleRoot && { kcMerkleRoot }) };
      const before = await rowsOf();
      await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('no-swm');
      expect(await rowsOf()).toEqual(before);
    });

    it.each<[string, Partial<GraphReconcileInput>]>([
      ['another version than the share has', { assertionVersion: 2n }],
      ['another KA than the UAL names', { kaId: PACKED_KA_ID + 1n }],
    ])('when the caller asks for %s', async (_name, asked) => {
      const { message } = await share();
      const before = await rowsOf();
      await expect(reconcile(chainAtVersionOne(message), message, asked)).resolves.toBe('no-swm');
      expect(await rowsOf()).toEqual(before);
    });

    it('when it is too large to compare with its head, which stays an error and is not read again', async () => {
      const { message } = await share(Array.from({ length: 600 }, (_, index) => (
        fact(`urn:event:${index}`, `"${'x'.repeat(20_000)}"`)
      )).concat(DATED));
      const query = vi.spyOn(store, 'query');
      await expect(reconcile(chainAtVersionOne(message), message)).rejects.toMatchObject({ code: 'NQUADS_BYTE_LIMIT_EXCEEDED' });
      expect(query.mock.calls.map(([, options]) => options?.source)).not.toContain('agent.finalization.publicContentByChainRoot');
    });

    it('when the head was recorded for no rows at all', async () => {
      const head = { assertionVersion: '1', publicTripleCount: 0, privateTripleCount: 0, access: { accessPolicy: 'public' } };
      await expect(findPublicContentByChainRoot(store, {
        contextGraphId: CG, ual: UAL, kaId: PACKED_KA_ID, merkleRoot: computeFlatKCRootV10([], []),
      }, head as unknown as KnowledgeAssetWorkspaceHead)).resolves.toBeUndefined();
    });

    // The transaction it names would be lost. The copy of a peer repairs it, or the next pass finds it current.
    it.each<[string, (vmGraph: string) => Promise<unknown>, Partial<ChainAdapter>?]>([
      ['whose version the chain does not tell right now', async () => {}, { readKnowledgeAssetVersionSnapshot: unavailable }],
      ['that lost its content', (vmGraph) => store.dropGraph(vmGraph)],
      ['that is only tentative', async () => {
        await store.deleteByPattern({ graph: META, subject: UAL, predicate: `${DKG}status` });
        await store.insert([{ subject: UAL, predicate: `${DKG}status`, object: '"tentative"', graph: META }]);
      }],
    ])('beside a copy with a transaction %s', async (_name, change, overrides) => {
      const { message } = await share();
      await change(await confirmWithTransaction(DATED, message.kcMerkleRoot));
      const before = await rowsOf();
      await expect(reconcile(chainAtVersionOne(message, overrides), message)).resolves.toBe('no-swm');
      expect(await rowsOf()).toEqual(before);
    });

    // The chain is asked before the write. A publish or a sync can confirm the KA in that time, and its record says more.
    it.each<[string, (message: FinalizationMessageMsg) => Promise<unknown>, boolean?]>([
      ['with its transaction while the chain is asked', (message) => confirmWithTransaction(DATED, message.kcMerkleRoot)],
      ['with its transaction while this pass waits for the lock', (message) => confirmWithTransaction(DATED, message.kcMerkleRoot), true],
      ['from the copy of a peer while the chain is asked', () => (
        storeKnowledgeAssetThroughSync({ store, contextGraphId: CG, scope: SCOPE, triples: DATED })
      )],
    ])('when another writer confirms the KA %s', async (_name, confirm, holdsTheLock) => {
      const { message } = await share();
      let written: string[] | undefined;
      const write = async () => {
        await confirm(message);
        written = await rowsOf();
      };
      await expect(reconcile(chainAtVersionOne(message, {
        getContextGraphAccessPolicy: async () => {
          if (holdsTheLock) {
            void withMaterializationLock(META, UAL, async () => {
              await new Promise((resolve) => { setTimeout(resolve, 50); });
              await write();
            });
          } else await write();
          return 0;
        },
      }), message)).resolves.toBe('no-swm');
      expect(written).toBeDefined();
      expect(await rowsOf()).toEqual(written);

      await expect(reconcile(chainAtVersionOne(message), message)).resolves.toBe('already-confirmed');
      expect(await rowsOf()).toEqual(written);
    });

    it('when the caller brings its own evidence for the version', async () => {
      const { message } = await share();
      const head = await resolveKnowledgeAssetWorkspaceHead({ store, graphManager, contextGraphId: CG, kaUal: UAL });
      const before = await rowsOf();
      await expect(reconcile(chainAtVersionOne(message), message, {
        trustedAssertionEvidence: {
          assertionVersion: '1', publicTripleCount: DATED.length, publicQuadsDigest: head!.publicQuadsDigest, privateTripleCount: 0,
          publisherPeerId: '12D3KooWPublisher', publisherAddress: PUBLISHER, transactionHash: TX_HASH, blockNumber: 123,
          blockHash: `0x${'cd'.repeat(32)}`, txIndex: 4, authorAddress: AUTHOR, accessPolicy: 'public', allowedPeers: [],
        },
      })).resolves.toBe('no-swm');
      expect(await rowsOf()).toEqual(before);
    });
  });
});
