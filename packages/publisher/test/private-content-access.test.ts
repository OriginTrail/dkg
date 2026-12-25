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
  generateKCMetadata,
  listPrivateContentOpenToAll,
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
  let sealedOnly: Set<string>;

  beforeEach(async () => {
    store = new OxigraphStore();
    sealedOnly = new Set();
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
  async function seal(assertionVersion = 1, { name = NAME, privatePart = true } = {}): Promise<Asset> {
    if (sealedOnly.has(name)) await publisher.assertionDiscard(CG, name, AUTHOR);
    sealedOnly.add(name);
    await publisher.assertionCreate(CG, name, AUTHOR);
    await publisher.assertionWrite(CG, name, AUTHOR, [triple('urn:public', `public ${assertionVersion}`)]);
    if (privatePart) {
      await publisher.assertionWritePrivate(CG, name, AUTHOR, [triple('urn:private', `private ${assertionVersion}`)]);
    }
    return finalizeRootlessAssertionForTest({
      publisher, store, contextGraphId: CG, name, agentAddress: AUTHOR, assertionVersion,
    });
  }

  async function share(options: PublisherAssertionPromoteOptions, assertionVersion?: number, name = NAME): Promise<Asset> {
    const asset = await seal(assertionVersion, { name });
    await publisher.assertionPromote(CG, name, AUTHOR, { publisherPeerId: OWNER, localOnly: true, ...options });
    sealedOnly.delete(name);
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

  describe('when the owner lists what every node may read', () => {
    const list = (page: { pageSize?: number; pageTimeMs?: number; cursor?: string } = {}) => listPrivateContentOpenToAll({
      store, eventBus: new TypedEventBus(), chainId: '31337', pageSize: 100, ...page,
    });
    const uals = (assets: ReadonlyArray<Pick<Asset, 'kaUal'>>) => assets.map(({ kaUal }) => kaUal).sort();
    const row = (subject: string, name: string, object: string, graph = META): Quad => (
      { subject, predicate: `http://dkg.io/ontology/${name}`, object, graph });
    const integer = (value: number) => `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`;

    async function publish(name: string, accessPolicy: Policy, privatePart = true): Promise<Asset> {
      const asset = await seal(1, { name, privatePart });
      await publisher.publish({
        ...envelope(asset).options, accessPolicy, ...(accessPolicy === 'allowList' ? { allowedPeers: [READER] } : {}),
      });
      return asset;
    }

    async function publishedByEarlierRelease(name: string, accessPolicy: Policy): Promise<Asset> {
      const asset = await seal(1, { name });
      await replaceLocallyTrustedKnowledgeAssetControls(store, asset.kaUal, await publishedMetadata(asset, accessPolicy));
      return asset;
    }

    /** A root-scoped asset with a public policy, and no row for the root of a private part. */
    async function rootScoped(number: number, privatePart: boolean): Promise<Pick<Asset, 'kaUal'>> {
      const kaUal = `did:dkg:31337/${AUTHOR}/${number}`;
      const member = `urn:member:${number}`;
      if (privatePart) await privateStore.storePrivateTriples(CG, member, [triple(member, 'private 1')]);
      await store.insert([
        row(kaUal, 'rootEntity', member), row(kaUal, 'contextGraph', CG_URI), row(kaUal, 'accessPolicy', '"public"'),
      ]);
      return { kaUal };
    }

    /** Two members in one public root-scoped asset, with the rows that releases up to 10.0.6 wrote. Only the second has a private part. */
    async function rootScopedWithMembers(number: number) {
      const kaUal = `did:dkg:31337/${AUTHOR}/${number}`;
      const members = [`urn:member:${number}-1`, `urn:member:${number}-2`];
      await privateStore.storePrivateTriples(CG, members[1]!, [triple(members[1]!, 'private 1')]);
      await store.insert(generateKCMetadata(
        { ual: kaUal, contextGraphId: CG, merkleRoot: new Uint8Array(32), publisherPeerId: OWNER, accessPolicy: 'public', timestamp: new Date(0) },
        members.map((rootEntity, index) => ({ rootEntity, kcUal: kaUal, tokenId: BigInt(index + 1), publicTripleCount: 1, privateTripleCount: index })),
      ));
      return { asset: { kaUal }, withoutPrivatePart: { kaUal: `${kaUal}/1` }, withPrivatePart: { kaUal: `${kaUal}/2` } };
    }

    it('has exactly the assets whose private part another node gets', async () => {
      const onlyMetadata = await seal(1, { name: 'only-metadata' });
      await publishedMetadata(onlyMetadata, 'public');
      const several = await rootScopedWithMembers(903);
      const given = [
        await publish('published', 'public'),
        await publishedByEarlierRelease('published-earlier', 'public'),
        await share({ accessPolicy: 'public' }, 1, 'shared'),
        await rootScoped(901, true),
        several.asset,
        several.withPrivatePart,
      ];
      const refused = [
        onlyMetadata,
        await publish('published-for-owner', 'ownerOnly'),
        await publish('published-for-some', 'allowList'),
        await publish('published-without-private-part', 'public', false),
        await publishedByEarlierRelease('published-earlier-for-some', 'allowList'),
        await share(FROM_PUBLIC_GRAPH, 1, 'shared-without-policy'),
        await seal(1, { name: 'draft' }),
        await rootScoped(902, false),
        several.withoutPrivatePart,
      ];
      for (const { kaUal } of given) expect(await ask(kaUal, OTHER)).toEqual(['"private 1"']);
      for (const { kaUal } of refused) expect(await ask(kaUal, OTHER)).toBe('refused');

      const { assets, ...rest } = await list();

      expect(assets.map(({ ual }) => ual)).toEqual(uals(given));
      expect(rest).toEqual({ unchecked: [] });
    });

    it('says which asset it is', async () => {
      const shared = await share({ accessPolicy: 'public' }, 1, 'shared');
      expect((await list()).assets).toEqual([{
        ual: shared.kaUal, contextGraphId: CG, name: 'shared', state: 'shared', assertionVersion: '1', privateTripleCount: 1,
      }]);

      await publisher.publish({ ...envelope(shared).options, accessPolicy: 'public', keepPrivateAccess: true });
      expect((await list()).assets).toEqual([expect.objectContaining({ ual: shared.kaUal, name: 'shared', state: 'published' })]);
    });

    it('has a root-scoped asset whose metadata makes its private part public', async () => {
      const whole = `did:dkg:31337/${AUTHOR}/900`;
      const part = `${whole}/1`;
      await privateStore.storePrivateTriples(CG, 'urn:root', [triple('urn:root', 'root-scoped')]);
      await store.insert([
        row(part, 'rootEntity', 'urn:root'), row(part, 'partOf', whole), row(part, 'privateTripleCount', integer(1)),
        row(part, 'privateMerkleRoot', `"0x${'11'.repeat(32)}"`),
        row(whole, 'contextGraph', CG_URI), row(whole, 'accessPolicy', '"public"'),
      ]);

      expect(await ask(part, OTHER)).toEqual(['"root-scoped"']);
      expect((await list()).assets).toEqual([{ ual: part, contextGraphId: CG, state: 'published', privateTripleCount: 1 }]);
    });

    it('does not say how many private triples there are when the metadata has no count', async () => {
      const { kaUal } = await rootScoped(901, true);
      expect((await list()).assets).toStrictEqual([{ ual: kaUal, contextGraphId: CG, state: 'published' }]);
    });

    it('comes in pages, also when a page has no asset', async () => {
      const assets = [await publish('one', 'public'), await publish('two', 'public'), await publish('three', 'public')]
        .sort((left, right) => (left.kaUal < right.kaUal ? -1 : 1));
      // A copy of an asset that another node published has no private part.
      await store.dropGraph(privateStore.knowledgeAssetPrivateGraphUri(CG, version(assets[1]!).scope));
      expect(await ask(assets[1]!.kaUal, OTHER)).toBe('refused');

      const pages: string[][] = [];
      let cursor: string | undefined;
      do {
        const page = await list({ pageSize: 1, cursor });
        pages.push(page.assets.map(({ ual }) => ual));
        cursor = page.nextCursor;
      } while (cursor !== undefined);

      expect(pages).toEqual([[assets[0]!.kaUal], [], [assets[2]!.kaUal]]);
    });

    it('ends a page when its time is up, and goes on from there in the next one', async () => {
      const [one, two, three] = uals([await publish('one', 'public'), await publish('two', 'public'), await publish('three', 'public')]);

      const first = await list({ pageTimeMs: 0 });
      expect(first.assets.map(({ ual }) => ual)).toEqual([one, two]);
      expect(first.nextCursor).toBe(two);

      const second = await list({ pageTimeMs: 0, cursor: first.nextCursor });
      expect(second.assets.map(({ ual }) => ual)).toEqual([three]);
      expect(second.nextCursor).toBeUndefined();
    });

    it('names an asset that it cannot check and still has the others', async () => {
      const unclear = await share({ accessPolicy: 'public' }, 1, 'unclear');
      const clear = await share({ accessPolicy: 'public' }, 1, 'clear');
      const otherGraph = 'did:dkg:context-graph:other/_shared_memory_meta';
      await store.insert([
        row(`${unclear.kaUal}#dkg-swm-head`, 'contentScopeVersion', integer(GRAPH_KA_CONTENT_SCOPE_VERSION), otherGraph),
        row(`${unclear.kaUal}#dkg-swm-head`, 'kaUal', unclear.kaUal, otherGraph),
      ]);

      expect(await list()).toEqual({
        assets: [expect.objectContaining({ ual: clear.kaUal })],
        unchecked: [{ ual: unclear.kaUal, reason: expect.stringContaining('ambiguous') }],
      });
    });

    it('no longer has an asset after an update without its private part and one with it', async () => {
      const { kaUal } = await publish(NAME, 'public');
      const update = async (assertionVersion: number, privatePart: boolean) => {
        const { kaId, options } = envelope(await seal(assertionVersion, { privatePart }));
        await publisher.update(kaId, options);
        return (await list()).assets.map(({ ual }) => ual);
      };

      expect(await update(2, true)).toEqual([kaUal]);
      expect(await update(3, false)).toEqual([]);
      expect(await update(4, true)).toEqual([]);
      expect(await ask(kaUal, OTHER)).toBe('refused');
      expect(await ask(kaUal, OWNER)).toEqual(['"private 4"']);
    });

    it('no longer has an asset after an update that names another policy', async () => {
      const { kaUal } = await publish(NAME, 'public');
      const { kaId, options } = envelope(await seal(2));
      await publisher.update(kaId, { ...options, accessPolicy: 'ownerOnly' });

      expect(await list()).toEqual({ assets: [], unchecked: [] });
      expect(await ask(kaUal, OTHER)).toBe('refused');
      expect(await ask(kaUal, OWNER)).toEqual(['"private 2"']);
    });
  });
});
