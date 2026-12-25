// SPDX-License-Identifier: Apache-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  TypedEventBus,
  contextGraphMetaUri,
  createGraphKnowledgeAssetScope,
  decodeAccessResponse,
  ed25519Sign,
  encodeAccessRequest,
  encodeWorkspacePublishRequest,
  generateEd25519Keypair,
  knowledgeAssetLayerGraphUri,
  type Ed25519Keypair,
} from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore, PrivateContentStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  DKGPublisher,
  computeFlatKCRootV10,
  computePrivateRootV10,
  generateGraphKnowledgeAssetMetadata,
  replaceLocallyTrustedKnowledgeAssetControls,
  resolveKnowledgeAssetWorkspaceHead,
} from '../src/index.js';
import { AccessHandler } from '../src/access-handler.js';
import type { PublisherAssertionPromoteOptions } from '../src/assertion-promote-types.js';
import { PrivateContentAccessRecords } from '../src/private-content-access.js';
import type { PromoteRecoveryBinding } from '../src/promote-recovery-binding.js';
import { parseSimpleNQuads } from '../src/publish-handler.js';
import { SharedMemoryHandler } from '../src/workspace-handler.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';

const CG = 'private-content-access';
const CG_URI = `did:dkg:context-graph:${CG}`;
const META = contextGraphMetaUri(CG);
const SWM_META = `${CG_URI}/_shared_memory_meta`;
const NAME = 'asset';
const AUTHOR = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const OWNER = 'owner-peer';
const READER = 'reader-peer';
const OTHER = 'other-peer';

type Asset = Awaited<ReturnType<typeof finalizeRootlessAssertionForTest>>;
type Policy = 'public' | 'ownerOnly' | 'allowList';
/** What a share is given when nobody named a policy for it and its context graph is public. */
const FROM_PUBLIC_GRAPH = { accessPolicy: 'public', accessPolicyNamed: false } as const;
const FOR_READER = { accessPolicy: 'allowList', allowedPeers: [READER] } as const;

const triple = (subject: string, value: string): Quad => ({ subject, predicate: 'urn:value', object: `"${value}"`, graph: '' });

describe('who may read the private part of a Knowledge Asset', () => {
  let store: OxigraphStore;
  let publisher: DKGPublisher;
  let privateStore: PrivateContentStore;
  let records: PrivateContentAccessRecords;
  let keypair: Ed25519Keypair;
  let sealedOnly: boolean;

  beforeEach(async () => {
    store = new OxigraphStore();
    sealedOnly = false;
    keypair = await generateEd25519Keypair();
    privateStore = new PrivateContentStore(store, new GraphManager(store));
    records = new PrivateContentAccessRecords(store, privateStore);
    publisher = new DKGPublisher({ store, chain: new NoChainAdapter(), eventBus: new TypedEventBus(), keypair });
    await store.insert([{
      subject: CG_URI, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
      object: 'https://dkg.network/ontology#ContextGraph', graph: META,
    }]);
  });

  const version = (asset: Pick<Asset, 'kaUal' | 'assertionVersion'>) => ({
    contextGraphId: CG, scope: createGraphKnowledgeAssetScope(asset.kaUal, asset.assertionVersion),
  });

  /** Ask this node for the private part, as another node does. */
  async function ask(kaUal: string, peerId: string): Promise<string[] | 'refused'> {
    const response = decodeAccessResponse(await new AccessHandler(store, new TypedEventBus()).handler(encodeAccessRequest({
      kaUal, requesterPeerId: peerId, paymentProof: new Uint8Array(0),
      requesterSignature: await ed25519Sign(new TextEncoder().encode(kaUal), keypair.secretKey),
      requesterPublicKey: keypair.publicKey,
    }), peerId as never));
    if (!response.granted) return 'refused';
    return parseSimpleNQuads(new TextDecoder().decode(response.nquads)).map((quad) => quad.object);
  }

  /** Write and seal a version with one public and one private triple. */
  async function seal(assertionVersion = 1): Promise<Asset> {
    if (sealedOnly) await publisher.assertionDiscard(CG, NAME, AUTHOR);
    sealedOnly = true;
    await publisher.assertionCreate(CG, NAME, AUTHOR);
    await publisher.assertionWrite(CG, NAME, AUTHOR, [triple('urn:public', `public ${assertionVersion}`)]);
    await publisher.assertionWritePrivate(CG, NAME, AUTHOR, [triple('urn:private', `private ${assertionVersion}`)]);
    return finalizeRootlessAssertionForTest({
      publisher, store, contextGraphId: CG, name: NAME, agentAddress: AUTHOR, assertionVersion,
    });
  }

  async function share(options: PublisherAssertionPromoteOptions, assertionVersion?: number): Promise<Asset> {
    const asset = await seal(assertionVersion);
    await publisher.assertionPromote(CG, NAME, AUTHOR, { publisherPeerId: OWNER, localOnly: true, ...options });
    sealedOnly = false;
    return asset;
  }

  const envelope = (asset: Asset) => {
    const { agentAddress, kaNumber } = version(asset).scope;
    return {
      kaId: (BigInt(agentAddress) << 96n) | BigInt(kaNumber),
      options: {
        contextGraphId: CG, quads: asset.publicQuads.map((quad) => ({ ...quad, graph: '' })), privateQuads: asset.privateQuads,
        publisherPeerId: OWNER, contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: asset.kaUal,
        assertionVersion: asset.assertionVersion, publicTripleCount: asset.publicQuads.length,
        privateTripleCount: asset.privateQuads.length, privateMerkleRoot: computePrivateRootV10(asset.privateQuads)!,
      },
    };
  };

  const publishedPolicy = async (kaUal: string) => {
    const rows = await store.query(`SELECT ?policy WHERE { GRAPH <${META}> { <${kaUal}> <http://dkg.io/ontology/accessPolicy> ?policy } }`);
    return rows.type === 'bindings' ? rows.bindings.map((row) => row['policy']) : [];
  };
  const draftHead = (asset: Asset) => resolveKnowledgeAssetWorkspaceHead({
    store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: asset.kaUal,
  });

  /** The metadata of a published version, without anything that this node keeps for itself. */
  async function publishedMetadata(asset: Asset, accessPolicy: Policy, peerId = OWNER): Promise<Quad[]> {
    const privateMerkleRoot = computePrivateRootV10(asset.privateQuads)!;
    const rows = generateGraphKnowledgeAssetMetadata({
      ual: asset.kaUal, contextGraphId: CG, merkleRoot: computeFlatKCRootV10(asset.publicQuads, [privateMerkleRoot]),
      publisherPeerId: peerId, accessPolicy, ...(accessPolicy === 'allowList' ? { allowedPeers: [READER] } : {}),
      timestamp: new Date(0), assertionVersion: asset.assertionVersion, publicTripleCount: asset.publicQuads.length,
      privateTripleCount: asset.privateQuads.length, privateMerkleRoot,
      assertionGraph: knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, version(asset).scope),
    }, { status: 'tentative' });
    await store.insert(rows);
    return rows;
  }

  describe('of a published version', () => {
    it.each(['public', 'ownerOnly', 'allowList'] as const)('is nobody without a setting of this node, whatever the metadata says (%s)', async (policy) => {
      const asset = await seal();
      await publishedMetadata(asset, policy, OTHER);

      expect(await ask(asset.kaUal, OTHER)).toBe('refused');
      expect(await ask(asset.kaUal, READER)).toBe('refused');
    });

    it('is recorded separately from the policy in the metadata', async () => {
      const asset = await seal();
      await publishedMetadata(asset, 'public');
      await records.record(version(asset), { publisherPeerId: OWNER, accessPolicy: 'allowList', allowedPeers: [READER] });

      expect(await ask(asset.kaUal, READER)).toEqual(['"private 1"']);
      expect(await ask(asset.kaUal, OTHER)).toBe('refused');
    });

    it('is taken from the settings that an earlier release saved for this version', async () => {
      const asset = await seal();
      await replaceLocallyTrustedKnowledgeAssetControls(store, asset.kaUal, await publishedMetadata(asset, 'allowList'));

      expect(await ask(asset.kaUal, READER)).toEqual(['"private 1"']);
      expect(await ask(asset.kaUal, OTHER)).toBe('refused');
    });

    it('is not taken from the settings of an older version', async () => {
      const first = await seal();
      await replaceLocallyTrustedKnowledgeAssetControls(store, first.kaUal, await publishedMetadata(first, 'public'));
      await store.deleteByPattern({ graph: META, subject: first.kaUal });
      const second = await seal(2);
      await publishedMetadata(second, 'public');

      expect(await ask(second.kaUal, READER)).toBe('refused');
    });
  });

  describe('of a shared draft', () => {
    it('is the owner when nobody named a policy, also after publishing it', async () => {
      const asset = await share(FROM_PUBLIC_GRAPH);
      // The draft is still announced with the policy of its context graph, which decides how it travels.
      expect((await draftHead(asset))?.access).toMatchObject({ kind: 'persisted', accessPolicy: 'public' });
      expect(await ask(asset.kaUal, READER)).toBe('refused');
      expect(await ask(asset.kaUal, OWNER)).toEqual(['"private 1"']);

      await publisher.publish({ ...envelope(asset).options, accessPolicy: 'public', keepPrivateAccess: true });

      expect(await publishedPolicy(asset.kaUal)).toEqual(['"public"']);
      expect(await ask(asset.kaUal, READER)).toBe('refused');
      expect(await ask(asset.kaUal, OWNER)).toEqual(['"private 1"']);
    });

    it('is whom the caller named, also after publishing it from shared memory', async () => {
      const asset = await share(FOR_READER);
      expect(await ask(asset.kaUal, READER)).toEqual(['"private 1"']);
      expect(await ask(asset.kaUal, OTHER)).toBe('refused');

      const { agentAddress, kaNumber } = version(asset).scope;
      const { quads: _quads, privateQuads: _privateQuads, ...published } = envelope(asset).options;
      await publisher.publishFromSharedMemory(CG, 'all', {
        ...published, sharedMemoryScope: { kind: 'named-lifecycle', identity: { agentAddress, kaNumber: BigInt(kaNumber) } },
      });

      expect(await publishedPolicy(asset.kaUal)).toEqual(['"ownerOnly"']);
      expect(await ask(asset.kaUal, READER)).toEqual(['"private 1"']);
      expect(await ask(asset.kaUal, OTHER)).toBe('refused');
    });

    it('is everyone when the caller named that', async () => {
      const asset = await share({ accessPolicy: 'public' });

      expect(await ask(asset.kaUal, OTHER)).toEqual(['"private 1"']);
    });

    it.each([
      ['whoever had it in the published version', FROM_PUBLIC_GRAPH, { accessPolicy: 'allowList', allowedPeers: [READER] }],
      ['whom the caller names instead', { accessPolicy: 'ownerOnly' }, { accessPolicy: 'ownerOnly', allowedPeers: [] }],
    ] as const)('is, for the next version, %s', async (_case, named, access) => {
      const first = await seal();
      await publisher.publish({ ...envelope(first).options, accessPolicy: 'allowList', allowedPeers: [READER] });

      const second = await share(named, 2);
      expect(await records.read(version(second))).toEqual({ publisherPeerId: OWNER, ...access });

      const { kaId, options } = envelope(second);
      await publisher.update(kaId, { ...options, accessPolicy: 'public', keepPrivateAccess: true });
      expect(await ask(second.kaUal, READER)).toEqual(access.accessPolicy === 'allowList' ? ['"private 2"'] : 'refused');
      expect(await ask(second.kaUal, OTHER)).toBe('refused');
      expect(await ask(second.kaUal, OWNER)).toEqual(access.accessPolicy === 'allowList' ? 'refused' : ['"private 2"']);
    });

    describe('of an author whose asset came back from another owner', () => {
      const AUTHOR_OF_VERSION = 'http://www.w3.org/ns/prov#wasAttributedTo';
      const AUTHOR_AGAIN = { publisherPeerId: OWNER, accessPolicy: 'ownerOnly', allowedPeers: [] };

      it('is the author, and nobody that the other owner named', async () => {
        const first = await seal();
        await publisher.publish({ ...envelope(first).options, accessPolicy: 'allowList', allowedPeers: [READER] });
        await store.deleteByPattern({ graph: META, subject: first.kaUal, predicate: AUTHOR_OF_VERSION });
        await store.insert([{ graph: META, subject: first.kaUal, predicate: AUTHOR_OF_VERSION, object: `did:dkg:agent:0x${'22'.repeat(20)}` }]);

        const second = await share(FROM_PUBLIC_GRAPH, 2);
        expect(await records.read(version(second))).toEqual(AUTHOR_AGAIN);
        const { kaId, options } = envelope(second);
        await publisher.update(kaId, { ...options, accessPolicy: 'public', keepPrivateAccess: true });
        expect(await ask(second.kaUal, READER)).toBe('refused');
        expect(await ask(second.kaUal, OWNER)).toEqual(['"private 2"']);
      });

      it('is the author also while the chain does not say who signed the version before', async () => {
        const second = await seal(2);
        await replaceLocallyTrustedKnowledgeAssetControls(store, second.kaUal, await publishedMetadata(second, 'allowList', OTHER));
        const getKnowledgeAssetVersionAuthor = vi.fn(async () => { throw new Error('no answer'); });
        publisher = new DKGPublisher({
          store, chain: Object.assign(new NoChainAdapter(), { getKnowledgeAssetVersionAuthor }), eventBus: new TypedEventBus(), keypair,
        });

        expect(await records.read(version(await share(FROM_PUBLIC_GRAPH, 3)))).toEqual(AUTHOR_AGAIN);
        expect(getKnowledgeAssetVersionAuthor).toHaveBeenCalledOnce();
      });
    });

    it('is nobody but the owner for a draft of an earlier release, once it is published', async () => {
      const asset = await share({ accessPolicy: 'public' });
      await store.deleteByPattern({ subject: privateStore.knowledgeAssetPrivateGraphUri(CG, version(asset).scope) });
      expect(await ask(asset.kaUal, OWNER)).toBe('refused');

      await publisher.publish({ ...envelope(asset).options, accessPolicy: 'public', keepPrivateAccess: true });

      expect(await ask(asset.kaUal, OTHER)).toBe('refused');
      expect(await ask(asset.kaUal, OWNER)).toEqual(['"private 1"']);
    });

    it.each([
      ['named', { accessPolicy: 'public' }, true],
      ['taken from the context graph', FROM_PUBLIC_GRAPH, false],
    ] as const)('follows a queued share whose policy was %s', async (_case, policy, everyone) => {
      const asset = await seal();
      const options = { publisherPeerId: OWNER, localOnly: true, ...policy };
      const recoveryBinding = await publisher.prepareAssertionPromoteRecovery(CG, NAME, AUTHOR, options, false) as PromoteRecoveryBinding;
      // The worker only has the job, whose intent does not say where the policy came from.
      const stored = JSON.parse(JSON.stringify(recoveryBinding)) as PromoteRecoveryBinding;
      await publisher.assertionPromote(CG, NAME, AUTHOR, { ...options, accessPolicyNamed: undefined, recoveryBinding: stored });

      expect(await ask(asset.kaUal, OTHER)).toEqual(everyone ? ['"private 1"'] : 'refused');
      expect(await ask(asset.kaUal, OWNER)).toEqual(['"private 1"']);
    });

    it('is nobody but the owner for a queued share of an earlier release', async () => {
      const asset = await seal();
      const options = { publisherPeerId: OWNER, localOnly: true, accessPolicy: 'public' } as const;
      const { accessPolicyNamed: _missing, ...recoveryBinding } = await publisher.prepareAssertionPromoteRecovery(
        CG, NAME, AUTHOR, options, false,
      ) as PromoteRecoveryBinding;
      await publisher.assertionPromote(CG, NAME, AUTHOR, { ...options, recoveryBinding });

      expect(await ask(asset.kaUal, OTHER)).toBe('refused');
    });
  });

  describe('of an update', () => {
    it('is recorded before its content and stays when the local write fails', async () => {
      const first = await seal();
      await publisher.publish({ ...envelope(first).options, accessPolicy: 'allowList', allowedPeers: [READER] });
      const second = await seal(2);
      vi.spyOn(privateStore.constructor.prototype as PrivateContentStore, 'replaceKnowledgeAssetPrivateTriples')
        .mockRejectedValueOnce(new Error('disk full'));
      const { kaId, options } = envelope(second);

      await expect(publisher.update(kaId, options)).rejects.toThrow('disk full');

      expect(await records.read(version(second))).toEqual({ publisherPeerId: OWNER, accessPolicy: 'allowList', allowedPeers: [READER] });
    });

    it.each([
      ['public', { accessPolicy: 'ownerOnly', allowedPeers: [] }],
      ['allowList', { accessPolicy: 'allowList', allowedPeers: [READER] }],
    ] as const)('does not make it public when only the metadata has a policy (%s)', async (policy, access) => {
      const first = await seal();
      await publishedMetadata(first, policy);
      const second = await seal(2);
      const { kaId, options } = envelope(second);

      await publisher.update(kaId, options);

      expect(await records.read(version(second))).toEqual({ publisherPeerId: OWNER, ...access });
      expect(await ask(second.kaUal, OTHER)).toBe('refused');
    });

    it('replaces the record when the caller names a policy', async () => {
      const first = await seal();
      await publisher.publish({ ...envelope(first).options, accessPolicy: 'public' });
      expect(await ask(first.kaUal, OTHER)).toEqual(['"private 1"']);
      const { kaId, options } = envelope(await seal(2));

      await publisher.update(kaId, { ...options, accessPolicy: 'ownerOnly' });

      expect(await ask(first.kaUal, OTHER)).toBe('refused');
      expect(await ask(first.kaUal, OWNER)).toEqual(['"private 2"']);
    });
  });

  describe('when another node offers the same version', () => {
    /** The other node knows everything that the owner announced, and names its own access. */
    async function offer(asset: Asset, accessPolicy: Policy) {
      const { agentAddress, kaNumber } = version(asset).scope;
      return new SharedMemoryHandler(store, new TypedEventBus()).handle(encodeWorkspacePublishRequest({
        contextGraphId: CG, nquads: new TextEncoder().encode(asset.publicQuads
          .map((quad) => `<${quad.subject}> <${quad.predicate}> ${quad.object} <${CG_URI}> .`).join('\n')),
        manifest: [], publisherPeerId: OTHER, shareOperationId: `offer-${accessPolicy}`, timestampMs: Date.now(),
        agentAddress, kaNumber, contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: asset.kaUal,
        assertionVersion: asset.assertionVersion, publicTripleCount: asset.publicQuads.length,
        privateTripleCount: asset.privateQuads.length, privateMerkleRoot: computePrivateRootV10(asset.privateQuads)!, accessPolicy,
      }), OTHER);
    }

    it.each(['public', 'ownerOnly'] as const)('stays as recorded for a draft that is no longer shared (%s)', async (policy) => {
      const asset = await share(FOR_READER);
      await store.deleteByPattern({ graph: SWM_META });
      expect(await draftHead(asset)).toBeUndefined();

      expect(await offer(asset, policy)).toMatchObject({ applied: true });

      expect((await draftHead(asset))?.publisherPeerId).toBe(OTHER);
      expect(await ask(asset.kaUal, OTHER)).toBe('refused');
      expect(await ask(asset.kaUal, READER)).toEqual(['"private 1"']);
    });

    it('stays as an earlier release saved it for a published version', async () => {
      const asset = await seal();
      await replaceLocallyTrustedKnowledgeAssetControls(store, asset.kaUal, await publishedMetadata(asset, 'allowList'));

      expect(await offer(asset, 'public')).toMatchObject({ applied: true });

      expect(await ask(asset.kaUal, READER)).toEqual(['"private 1"']);
      expect(await ask(asset.kaUal, OTHER)).toBe('refused');
    });
  });
});
