import { VmPublishIntentMethods } from '../src/vm-publish-intent.js';
import { FinalizedVmPublishMethods } from '../src/vm-publish-finalized.js';
import { afterConfirmedGraphScopedVmPublishV1 } from '../src/internal/confirmed-publish-tail.js';
import { ConfirmedCatalogObligationErrorV1 } from '../src/confirmed-catalog-obligation-error.js';
import { validateVmPublishDeployment } from '../src/vm-publish-workflow.js';
import { QueuedVmPublishMethods } from '../src/vm-publish-queued.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ethers } from 'ethers';
import { createOperationContext, buildUpdateAuthorAttestationTypedData, MemoryLayer, assertionLifecycleUri, buildAssertionSealQuads, buildAuthorAttestationTypedData, createGraphKnowledgeAssetScope, contextGraphAssertionUri, contextGraphLayerUri, contextGraphMetaUri, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { GraphManager, PrivateContentStore, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { TripleStoreAsyncLiftPublisher, VM_CURRENT_ASSERTION_PRED, generateGraphKnowledgeAssetMetadata, type KnowledgeAssetVmPublishRequest, type PublishOptions, type PublishResult } from '@origintrail-official/dkg-publisher';
import type { DKGAgent } from '../src/dkg-agent.js';
import { resolveCuratedV2CatalogCapability, PublishMethods } from '../src/dkg-agent-publish.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import type { AssertionFinalizeResult } from '../src/assertion-finalize-types.js';
import { confirmedPublicationCatalogConfigV1 } from './support/confirmed-publication-harness.js';
import { createPromotionAgentForTest } from './_helpers/promotion-agent.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { stageShareOfQueuedPublish } from './_helpers/staged-knowledge-asset.js';

import {
  type TransferInputs, createTransferredAsset, publishUpdate, author, kaId, ual, contextGraphId, name, quads, root, prior, sealInput, seal, createPublishHost, queued, withPrivatePayload
} from './_helpers/transferred-knowledge-asset.js';

describe('internal catalog confirmation', () => {
  const input = {
    contextGraphId, assertionCoordinate: name, seal, assertionUri: contextGraphAssertionUri(contextGraphId, author, name),
    ctx: createOperationContext('publishFromSWM'), publicationLabel: 'publish' as const,
  };
  it.each(['tentative', 'failed'] as const)('ignores %s publications', async status => {
    const observer = { observeRfc64ConfirmedVmV1: vi.fn() };
    await afterConfirmedGraphScopedVmPublishV1(observer, { ...input, status });
    expect(observer.observeRfc64ConfirmedVmV1).not.toHaveBeenCalled();
  });
  it('retains the observer failure as the cause of a confirmed catalog obligation', async () => {
    const cause = new Error('catalog unavailable');
    const observer = { observeRfc64ConfirmedVmV1: vi.fn().mockRejectedValue(cause) };
    const result = afterConfirmedGraphScopedVmPublishV1(observer, { ...input, status: 'confirmed' });
    await expect(result).rejects.toBeInstanceOf(ConfirmedCatalogObligationErrorV1);
    await expect(result).rejects.toMatchObject({ cause, code: 'CONFIRMED_CATALOG_OBLIGATION_PENDING' });
    expect(observer.observeRfc64ConfirmedVmV1).toHaveBeenCalledOnce();
  });
});

describe('shared named KA VM publication', () => {
  it('preserves the historical catalog capability export', async () => {
    const moved = await import('../src/vm-publish-workflow-helpers.js');
    expect(resolveCuratedV2CatalogCapability).toBe(moved.resolveCuratedV2CatalogCapability);
  });
  it.each(['direct', 'queued', 'direct-cleanup', 'direct-cleanup-failure'] as const)('%s update stamps the same lifecycle, provenance and exact cleanup', async mode => {
    const store = new OxigraphStore();
    const lifecycle = assertionLifecycleUri(contextGraphId, author, name);
    const assertion = contextGraphAssertionUri(contextGraphId, author, name);
    const meta = contextGraphMetaUri(contextGraphId);
    const clear = vi.fn(async () => true); const marker = vi.fn(async () => {});
    const clearAfter = mode === 'direct-cleanup' || mode === 'direct-cleanup-failure';
    const remainingClear = vi.fn(async (..._args: unknown[]) => {
      if (mode === 'direct-cleanup-failure') throw new Error('remaining cleanup unavailable');
    });
    const warn = vi.fn();
    const attestation: Awaited<ReturnType<PublishMethods['_buildPrecomputedUpdateAttestationForSeal']>> = {
      expectedNewMerkleRoot: root, authorAddress: author,
      signature: { r: seal.authorAttestationR, vs: seal.authorAttestationVS }, schemeVersion: 1 };
    const result: PublishResult = { kaId, ual, merkleRoot: root, kaManifest: [], status: 'confirmed',
      onChainResult: { txHash: '0xtx', blockNumber: 10, blockTimestamp: 0, batchId: kaId,
        startKAId: kaId, endKAId: kaId, publisherAddress: author } };
    const update = vi.fn(async () => result);
    const buildAttestation = vi.fn(async () => attestation);
    const host = createPublishHost(store, author, {
      log: { warn, info: vi.fn() }, gossip: { publish: vi.fn(async () => {}) },
      publisher: { clearPublishedKnowledgeAssetSwm: clear,
        clearSwmShareComplete: marker, clearRemainingSharedMemory: remainingClear },
      _buildPrecomputedUpdateAttestationForSeal: buildAttestation,
      update, retireLegacySwmAfterVerifiedVmTwin: async () => {},
      observeRfc64ConfirmedVmV1: async () => {},
      publishedNamedKaVmLifecycleWriter: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) =>
        applyPublishedNamedKaVmLifecycle(store, input),
    });
    try {
      await store.insert([
        ...buildAssertionSealQuads({ ...sealInput, assertionUri: assertion, metaGraph: meta }),
        { subject: lifecycle, predicate: VM_CURRENT_ASSERTION_PRED, object: `"${prior}"`, graph: meta },
      ]);
      if (mode === 'queued') await stageShareOfQueuedPublish(store, queued, quads);
      const output = mode === 'queued'
        ? QueuedVmPublishMethods.prototype.publishQueuedKnowledgeAssetVmPublish.call(host, queued, { contextGraphId, quads } as PublishOptions)
        : FinalizedVmPublishMethods.prototype.publishFromFinalizedAssertion.call(host, contextGraphId, name,
          { clearSharedMemoryAfter: clearAfter });
      const published = await output;
      expect(published.status).toBe('confirmed');
      expect(remainingClear).toHaveBeenCalledTimes(clearAfter ? 1 : 0);
      // The caller asked for this clear, so the answer says when it failed. The warning has the operation ID of the clear.
      if (mode === 'direct-cleanup-failure') {
        expect(published).toMatchObject({ sharedMemoryClearError: 'remaining cleanup unavailable' });
        expect(warn.mock.calls).toEqual([[remainingClear.mock.calls[0]![2],
          `Failed to clear remaining SWM after confirmed publish of <${lifecycle}>: remaining cleanup unavailable`]]);
      } else {
        expect(published).not.toHaveProperty('sharedMemoryClearError');
      }
      expect(update.mock.contexts).toEqual([host]);
      expect(buildAttestation.mock.contexts).toEqual([host]);
      expect(update).toHaveBeenCalledExactlyOnceWith(kaId, contextGraphId, quads, [], expect.objectContaining({
        precomputedUpdateAttestation: attestation, kaUal: ual, assertionVersion: '2', publicTripleCount: 1,
      }));
      expect(clear).toHaveBeenCalledExactlyOnceWith(contextGraphId, {
        kind: 'named-lifecycle', identity: { agentAddress: author, kaNumber: 7n },
      }, undefined, expect.any(Object), ual, '2', { publicQuads: quads, privateMerkleRoot: undefined });
      const expectedVm = contextGraphLayerUri(contextGraphId, MemoryLayer.VerifiableMemory, author, 7n);
      expect(await store.query(`ASK { GRAPH <${meta}> {
        <${lifecycle}> <${VM_CURRENT_ASSERTION_PRED}> "${ethers.hexlify(root).slice(2)}" ;
          <http://dkg.io/ontology/state> "published" ;
          <http://dkg.io/ontology/memoryLayer> "VM" ;
          <http://dkg.io/ontology/assertionGraph> <${expectedVm}> ;
          <http://www.w3.org/ns/prov#wasRevisionOf> <${lifecycle}#assertion-${prior}> .
      } }`)).toMatchObject({ type: 'boolean', value: true });
      expect(marker).toHaveBeenCalledExactlyOnceWith(contextGraphId, name, author, undefined);
    } finally { await store.close(); }
  });
});

describe.each(['direct', 'queued'] as const)('%s after an ownership transfer', mode => {
  const transfer = (inputs?: TransferInputs) => createTransferredAsset(mode, inputs);

  if (mode === 'queued') {
    it('checks the lifecycle number when the queue did not capture a number', async () => {
      const f = await transfer({ kaNumber: '8', omitQueuedNumber: true });
      await expect(f.publish()).rejects.toThrow(/kaId number 8 does not match (graph-scoped )?UAL number 7/);
      expect(f.owner).not.toHaveBeenCalled();
      expect(f.stage).not.toHaveBeenCalled();
      expect(f.submit).not.toHaveBeenCalled();
      expect(f.privateWrite).not.toHaveBeenCalled();
      expect(await f.read()).toEqual(f.secret);
    });

    it('rejects a staged share from a different publisher before submitting', async () => {
      const f = await transfer({ stagedPeer: 'another-peer' });
      await expect(f.publish()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
      expect(f.stage).toHaveBeenCalledOnce();
      expect(f.submit).not.toHaveBeenCalled();
    });
  }

  it('publishes with the new owner and preserves the sealed private part', async () => {
    const f = await transfer();
    await expect(f.publish()).resolves.toMatchObject({ status: 'confirmed' });
    const lifecycle = assertionLifecycleUri(contextGraphId, f.address, name);
    const expectedVm = contextGraphLayerUri(contextGraphId, MemoryLayer.VerifiableMemory, author, 7n);
    expect(await f.store.query(`ASK { GRAPH <${contextGraphMetaUri(contextGraphId)}> {
      <${lifecycle}> <${VM_CURRENT_ASSERTION_PRED}> "${ethers.hexlify(f.sealed.merkleRoot).slice(2)}" ;
        <http://dkg.io/ontology/assertionGraph> <${expectedVm}> .
    } }`)).toMatchObject({ type: 'boolean', value: true });
    expect(f.marker).toHaveBeenCalledExactlyOnceWith(contextGraphId, name, f.address, undefined);
    expect(f.load).toHaveBeenCalledTimes(mode === 'direct' ? 1 : 0);
    expect(f.stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      contextGraphId, kaUal: ual, assertionVersion: '2', agentAddress: author,
      privateMerkleRoot: f.sealed.privateMerkleRoot, privateTripleCount: 1,
      ...(mode === 'queued' ? { shareOperationId: queued.shareOperationId, reuseExistingOperation: true } : {}),
    }));
    expect(f.owner).toHaveBeenCalledExactlyOnceWith(kaId);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith(kaId, expect.objectContaining({ kaUal: ual }));
    expect(f.resolveSigner).toHaveBeenCalledOnce();
    expect(ethers.getAddress(f.resolveSigner.mock.calls[0]![0])).toBe(f.address);
    const { precomputedUpdateAttestation: attestation } = f.submit.mock.calls[0]![1];
    if (!attestation) throw new Error('missing submitted update attestation');
    expect(attestation.authorAddress).toBe(f.address);
    expect(attestation.expectedNewMerkleRoot).toEqual(f.sealed.merkleRoot);
    const typed = buildUpdateAuthorAttestationTypedData({
      chainId: 31337n, kav10Address: author, kaId, newMerkleRoot: f.sealed.merkleRoot,
      authorAddress: f.address, schemeVersion: 1,
    });
    expect(ethers.verifyTypedData(typed.domain, typed.types, typed.message, ethers.Signature.from({
      r: ethers.hexlify(attestation.signature.r), yParityAndS: ethers.hexlify(attestation.signature.vs),
    }))).toBe(f.address);
    // Queued retries reuse the durable shared operation without rewriting it.
    if (mode === 'direct') {
      expect(f.privateWrite).toHaveBeenCalledExactlyOnceWith(
        contextGraphId, createGraphKnowledgeAssetScope(ual, '2'), f.secret, undefined,
      );
    } else expect(f.privateWrite).not.toHaveBeenCalled();
    expect(await f.read()).toEqual(f.secret);
  });

  it('requires the previous confirmed copy before staging an update by the new owner', async () => {
    const f = await transfer({ hasLocalCopy: false });
    await expect(f.publish()).rejects.toMatchObject({ code: 'ROOTLESS_KA_NOT_MATERIALIZED' });
    expect(f.stage).not.toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.privateWrite).not.toHaveBeenCalled();
    expect(await f.read()).toEqual(f.secret);
    await f.materialize();
    await expect(f.publish()).resolves.toMatchObject({ status: 'confirmed' });
    expect(f.submit).toHaveBeenCalledExactlyOnceWith(kaId, expect.objectContaining({ kaUal: ual }));
  });

  it.each([
    { inputs: { current: null }, reason: /does not match UAL author/ },
    { inputs: { kaNumber: '8' }, reason: /kaId number 8 does not match (graph-scoped )?UAL number 7/ },
    { inputs: { reservedKaId: kaId + 1n }, reason: `reservedKaId ${kaId + 1n} does not match UAL-derived kaId ${kaId}` },
  ])('rejects $inputs before owner lookup', async ({ inputs, reason }) => {
    const f = await transfer(inputs);
    await expect(f.publish()).rejects.toThrow(reason);
    expect(f.owner).not.toHaveBeenCalled();
    expect(f.stage).not.toHaveBeenCalled();
    expect(f.privateWrite).not.toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
    expect(await f.read()).toEqual(f.secret);
  });

  it('defers a missing ownership answer before either publication route can write', async () => {
    const f = await transfer();
    f.owner.mockRejectedValueOnce(new Error('owner not available'));
    await expect(f.publish()).rejects.toThrow('owner not available');
    expect(f.owner).toHaveBeenCalledExactlyOnceWith(kaId);
    expect(f.privateWrite).not.toHaveBeenCalled();
    expect(f.stage).not.toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
    expect(await f.read()).toEqual(f.secret);
  });

  it('rejects the wrong owner before any staging or private write', async () => {
    const f = await transfer({ chainOwner: author });
    await expect(f.publish()).rejects.toMatchObject({ code: 'KA_UPDATE_AUTHOR_NOT_OWNER' });
    expect(f.owner).toHaveBeenCalledExactlyOnceWith(kaId);
    expect(f.stage).not.toHaveBeenCalled();
    expect(f.privateWrite).not.toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
    expect(await f.read()).toEqual(f.secret);
  });
});

describe.each(['direct', 'queued'] as const)('%s verifies both parts of the seal before update', mode => {
  const { secret, privateRoot, sealed, request } = withPrivatePayload();

  it.each(['valid', 'public', 'private', 'missing private'] as const)('handles %s content', async scenario => {
    const store = new OxigraphStore();
    const publicPart = scenario === 'public' ? [{ ...quads[0]!, object: '"changed"' }] : quads;
    const privatePart = scenario === 'missing private' ? []
      : scenario === 'private' ? [{ ...secret[0]!, object: '"changed"' }] : secret;
    const update = vi.fn().mockRejectedValue(new Error('reached update'));
    const attest = vi.fn();
    const host = createPublishHost(store, author, {
      _loadSelectedSWMQuads: async () => publicPart,
      _buildPrecomputedUpdateAttestationForSeal: attest, update,
    });
    try {
      const metaGraph = contextGraphMetaUri(contextGraphId);
      await store.insert([
        ...buildAssertionSealQuads({ ...sealed, assertionUri: contextGraphAssertionUri(contextGraphId, author, name), metaGraph }),
        { subject: assertionLifecycleUri(contextGraphId, author, name), predicate: VM_CURRENT_ASSERTION_PRED,
          object: `"${prior}"`, graph: metaGraph },
      ]);
      if (mode === 'direct' && privatePart.length) {
        await new PrivateContentStore(store, new GraphManager(store)).replaceKnowledgeAssetPrivateTriples(
          contextGraphId, createGraphKnowledgeAssetScope(ual, '2'), privatePart,
        );
      }
      if (mode === 'queued') await stageShareOfQueuedPublish(store, request, quads);
      const output = publishUpdate(mode, host, request, publicPart, privatePart);
      if (scenario === 'valid') {
        await expect(output).rejects.toThrow('reached update');
        expect(update).toHaveBeenCalledExactlyOnceWith(kaId, contextGraphId, quads, secret,
          expect.objectContaining({ privateMerkleRoot: privateRoot, privateTripleCount: 1 }));
      } else {
        const reasons = {
          public: ['SWM Merkle root mismatch', 'VM publish Merkle mismatch'],
          private: ['private Merkle root mismatch', 'VM publish private Merkle mismatch'],
          'missing private': ['private triple count mismatch', 'VM publish triple-count mismatch'],
        } as const;
        await expect(output).rejects.toThrow(reasons[scenario][mode === 'direct' ? 0 : 1]);
        expect(attest).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      }
    } finally { await store.close(); }
  });
});

// Both entry points must reject a seal for another deployment before broadcast.
describe('sealed publication deployment binding', () => {
  it.each(['chain', 'deployment'] as const)('finalized entry point refuses a foreign %s before publication', async mismatch => {
    const store = new OxigraphStore();
    const update = vi.fn(); const publishFromSharedMemory = vi.fn();
    const host = Object.setPrototypeOf({
      store, localAgents: new Map(), writeLocks: new Map(), config: confirmedPublicationCatalogConfigV1(false),
      resolveFinalizedAssertionPublishAuthor: async () => author,
      publisher: { publishFromSharedMemory, hasSwmShareComplete: async () => true }, update,
      chain: { getEvmChainId: async () => mismatch === 'chain' ? 100n : 31337n,
        getKnowledgeAssetsLifecycleAddress: async () => mismatch === 'deployment' ? `0x${'22'.repeat(20)}` : author },
    }, PublishMethods.prototype) as unknown as DKGAgent;
    try {
      await store.insert(buildAssertionSealQuads({ ...sealInput,
        assertionUri: contextGraphAssertionUri(contextGraphId, author, name), metaGraph: contextGraphMetaUri(contextGraphId) }));
      await expect(FinalizedVmPublishMethods.prototype.publishFromFinalizedAssertion.call(host, contextGraphId, name))
        .rejects.toThrow(mismatch === 'chain' ? 'seal binds chainId=31337' : 'seal binds KAv10=');
      expect(publishFromSharedMemory).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled();
    } finally { await store.close(); }
  });
  it.each(['publishQueuedKnowledgeAssetVmPublish', 'publishFromFinalizedAssertion'] as const)('%s rejects a foreign chain or deployment', async source => {
    const chain = { getEvmChainId: vi.fn(async () => 100n), getKnowledgeAssetsLifecycleAddress: vi.fn(async () => author) } as unknown as DKGAgent['chain'];
    await expect(validateVmPublishDeployment(chain, seal, source)).rejects.toThrow('seal binds chainId=31337');
    vi.mocked(chain.getEvmChainId!).mockResolvedValue(31337n);
    vi.mocked(chain.getKnowledgeAssetsLifecycleAddress!).mockResolvedValue(`0x${'22'.repeat(20)}`);
    await expect(validateVmPublishDeployment(chain, seal, source)).rejects.toThrow('seal binds KAv10=');
    vi.mocked(chain.getKnowledgeAssetsLifecycleAddress!).mockResolvedValue(author.toUpperCase());
    await expect(validateVmPublishDeployment(chain, seal, source)).resolves.toBeUndefined();
  });
});

/** A node's chain, as its agent and its publisher both see it. */
class DeploymentChain extends MockChainAdapter {
  constructor(readonly evmChainId: bigint, readonly kav10Address: string) { super(`mock:${evmChainId}`); }
  override async getEvmChainId() { return this.evmChainId; }
  override async getKnowledgeAssetsLifecycleAddress() { return this.kav10Address; }
}

// The refusals tell the author what to do. These do it with the real share, pull-from and finalize, up to the
// publication itself.
describe('the way on from a seal for another chain or deployment', () => {
  const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
  const otherChain = { target: new DeploymentChain(100n, author), refusal: 'seal binds chainId=31337',
    advice: 'Check which chain this node is configured for, or create a new asset to publish on this chain.' };
  const otherDeployment = { target: new DeploymentChain(31337n, `0x${'22'.repeat(20)}`), refusal: `seal binds KAv10=${author}`,
    advice: 'First check which deployment (Hub) this node is configured for. If it moved on purpose, create a new asset. '
      + 'If only the contract was replaced, the author can replace the seal: share any newer edits, re-open the shared copy with '
      + 'wm/pull-from (layer "swm"), then finalize, share and publish. Finalizing alone keeps this seal.' };
  // The contract differs as well: the advice is still the one for another chain.
  const otherChainAndContract = { ...otherChain, target: new DeploymentChain(100n, `0x${'22'.repeat(20)}`) };
  const literals = (part: Quad[]) => [...new Set(part.filter(quad => quad.object.startsWith('"')).map(quad => quad.object.slice(1, -1)))].sort();

  async function startNode(store: OxigraphStore, chain: DeploymentChain, kaNumberAllocator = makeTestKaNumberAllocator()) {
    const { agent } = await createPromotionAgentForTest(store, { agentAddress: wallet.address, peerId: 'peer', chain });
    Object.assign(agent, { kaNumberAllocator, writeLocks: new Map(), reconciledKaAuthors: new Set(), localAgents: new Map(),
      resolveFinalizedAssertionPublishAuthor: async () => wallet.address,
      publishFromSharedMemory: vi.fn().mockRejectedValue(new Error('reached publication')) });
    return {
      agent,
      create: (asset = name) => agent.assertion.create(contextGraphId, asset),
      write: (label: string, asset = name) => agent.assertion.write(contextGraphId, asset, {
        public: { '@id': 'urn:asset', 'urn:label': label, 'urn:part': { 'urn:label': 'blank' } },
        private: { '@id': 'urn:asset', 'urn:secret': `${label} secret` } }),
      finalize: (asset = name): Promise<AssertionFinalizeResult> => agent.assertion.finalize(contextGraphId, asset, {
        authorAgentAddress: wallet.address,
        authorSignTypedData: async (typed: ReturnType<typeof buildAuthorAttestationTypedData>) => {
          const signature = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
          return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
        },
      }),
      share: (asset = name) => agent.assertion.promote(contextGraphId, asset),
      reopen: (layer = 'swm') => agent.assertion.pullFrom(contextGraphId, name, layer),
      publish: (asset = name) => (agent as DKGAgent).publishFromFinalizedAssertion(contextGraphId, asset),
      draft: async () => ({ public: literals(await agent.assertion.query(contextGraphId, name)),
        private: literals(await agent.assertion.queryPrivate(contextGraphId, name)) }),
      /** The seal that reached the publication is one that the author signed for this node's chain and contract. */
      expectPublishedSealFor: ({ evmChainId: chainId, kav10Address }: DeploymentChain) => {
        const { precomputedAttestation: attestation, reservedKaId } = agent.publishFromSharedMemory.mock.calls[0]![2];
        const typed = buildAuthorAttestationTypedData({ chainId, kav10Address, merkleRoot: attestation.expectedMerkleRoot,
          authorAddress: wallet.address, reservedKaId, schemeVersion: attestation.schemeVersion });
        expect(ethers.verifyTypedData(typed.domain, typed.types, typed.message, ethers.Signature.from({
          r: ethers.hexlify(attestation.signature.r), yParityAndS: ethers.hexlify(attestation.signature.vs),
        }))).toBe(wallet.address);
      },
    };
  }

  /** An asset sealed for one deployment, on a node that has since moved to `target`. `original` is its latest seal. */
  async function staleSeal(target: DeploymentChain,
    state: 'never shared' | 'shared' | 'edited since its share' | 'published' | 'published, with a newer version shared') {
    const store = new OxigraphStore();
    const allocator = makeTestKaNumberAllocator();
    const before = await startNode(store, new DeploymentChain(31337n, author), allocator);
    await before.create();
    await before.write('first');
    let original = await before.finalize();
    if (state !== 'never shared') await before.share();
    if (state === 'edited since its share') {
      await before.reopen();
      await before.write('second');
      original = await before.finalize();
    }
    if (state.startsWith('published')) {
      // The confirmed mint, without its chain: it records the published copy and uses up the shared one.
      before.agent.publishFromSharedMemory = async (...[, , options]: Parameters<DKGAgent['publishFromSharedMemory']>) => {
        const { kaUal: ual, assertionVersion, reservedKaId } = original;
        const assertionGraph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, assertionVersion));
        const content: Quad[] = await before.agent._loadSelectedSWMQuads(contextGraphId, 'all', undefined, options!.sharedMemoryScope);
        await store.insert([...content.map(quad => ({ ...quad, graph: assertionGraph })), ...generateGraphKnowledgeAssetMetadata(
          { ...original, ual, contextGraphId, assertionGraph, publisherPeerId: 'peer', accessPolicy: 'public', timestamp: new Date(0) },
          { status: 'confirmed', confirmation: { kind: 'finalized-materialization',
            provenance: { batchId: reservedKaId, materializedVersion: { blockNumber: 1, txIndex: 0 } } } })]);
        await before.agent.publisher.clearPublishedKnowledgeAssetSwm(contextGraphId, options!.sharedMemoryScope!, undefined,
          createOperationContext('publishFromSWM'), ual, assertionVersion);
        return { kaId: reservedKaId, ual, status: 'confirmed', kaManifest: [] };
      };
      before.agent.publishedNamedKaVmLifecycleWriter = (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) =>
        applyPublishedNamedKaVmLifecycle(store, input);
      before.agent.observeRfc64ConfirmedVmV1 = async () => {};
      await before.publish();
    }
    if (state === 'published, with a newer version shared') {
      await before.reopen('vm');
      await before.write('second');
      original = await before.finalize();
      await before.share();
    }
    return { store, original, ...await startNode(store, target, allocator) };
  }

  /** The same content, number and version, sealed for this node's contract. */
  function expectSameAsset(resealed: AssertionFinalizeResult, original: AssertionFinalizeResult, { kav10Address }: DeploymentChain) {
    expect(original).toMatchObject({ privateMerkleRoot: expect.any(Uint8Array), reservedKaId: expect.any(BigInt), kav10Address: author });
    expect(resealed).toEqual({ ...original, kav10Address, eip712Digest: expect.any(String) });
  }

  it.each(['never shared', 'shared', 'edited since its share'] as const)('replaces a seal for another deployment and keeps all content: %s', async state => {
    const { target, refusal, advice } = otherDeployment;
    const { store, original, finalize, share, reopen, publish, draft, expectPublishedSealFor } = await staleSeal(target, state);
    try {
      if (state === 'never shared') await expect(publish()).rejects.toMatchObject({ code: 'PUBLISH_NOT_FULL_SHARE' });
      if (state !== 'shared') await share();
      const refused = await publish().catch((error: Error) => error);
      expect(refused).toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining(refusal) });
      expect(refused).toMatchObject({ message: expect.stringContaining(advice) });

      await reopen();
      const labels = state === 'edited since its share' ? ['first', 'second'] : ['first'];
      expect(await draft()).toEqual({ public: ['blank', ...labels], private: labels.map(label => `${label} secret`) });
      expectSameAsset(await finalize(), original, target);
      await share();
      await expect(publish()).rejects.toThrow('reached publication');
      expectPublishedSealFor(target);
    } finally { await store.close(); }
  });

  it('replaces the seal of a newer version of a published asset and updates the same asset', async () => {
    const { refusal, advice } = otherDeployment;
    // The contract was replaced and the assets stayed, so the chain still knows this one.
    const target = Object.assign(new DeploymentChain(31337n, `0x${'22'.repeat(20)}`), { getKnowledgeAssetOwner: async () => wallet.address });
    const { store, agent, original, finalize, share, reopen, publish } = await staleSeal(target, 'published, with a newer version shared');
    agent.localAgents.set(wallet.address, { mode: 'custodial', privateKey: wallet.privateKey });
    Object.assign(agent, { getContextGraphOnChainId: async () => null, _resolveInlineEncryption: async () => ({}) });
    const update = vi.spyOn(agent.publisher, 'updateKnowledgeAssetFromStagedSharedWorkingMemoryV1').mockRejectedValue(new Error('reached update'));
    try {
      const refused = await publish().catch((error: Error) => error);
      expect(refused).toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining(refusal) });
      expect(refused).toMatchObject({ message: expect.stringContaining(advice) });

      await reopen();
      expect(original.assertionVersion).toBe('2');
      expectSameAsset(await finalize(), original, target);
      await share();
      // `update()` has checked the new signature, the owner and the version by then.
      await expect(publish()).rejects.toThrow('reached update');
      expect(update.mock.calls[0]).toMatchObject([original.reservedKaId, { kaUal: original.kaUal, assertionVersion: '2' }]);
      expect(agent.publishFromSharedMemory).not.toHaveBeenCalled();
    } finally { await store.close(); }
  });

  it.each([otherChain, otherDeployment])('finalizing again keeps the old seal: $refusal', async ({ target, refusal }) => {
    const { store, agent, finalize, share, publish } = await staleSeal(target, 'never shared');
    try {
      await expect(finalize()).resolves.toMatchObject({ chainId: 31337n, kav10Address: author });
      await share();
      await expect(finalize()).rejects.toThrow('assertionFinalize');
      await expect(publish()).rejects.toThrow(refusal);
      expect(agent.publishFromSharedMemory).not.toHaveBeenCalled();
    } finally { await store.close(); }
  });

  it.each([
    ['another chain', otherChain], ['another chain and contract', otherChainAndContract],
  ])('sends the author of an asset for %s to a new asset', async (_case, { target, refusal, advice }) => {
    const { store, create, write, finalize, share, publish, expectPublishedSealFor } = await staleSeal(target, 'shared');
    try {
      const refused = await publish().catch((error: Error) => error);
      expect(refused).toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining(refusal) });
      expect(refused).toMatchObject({ message: expect.stringContaining(advice) });
      expect(refused).toMatchObject({ message: expect.not.stringContaining('wm/pull-from') });

      await create('new');
      await write('first', 'new');
      expect(await finalize('new')).toMatchObject({ kaUal: `did:dkg:mock:100/${wallet.address.toLowerCase()}/1` });
      await share('new');
      await expect(publish('new')).rejects.toThrow('reached publication');
      expectPublishedSealFor(target);
    } finally { await store.close(); }
  });

  it('does not send the author of a published asset to a shared copy that is used up', async () => {
    const { store, agent, reopen, publish } = await staleSeal(otherDeployment.target, 'published');
    try {
      await expect(reopen()).rejects.toThrow('swm-memory=0');
      await expect(publish()).rejects.toMatchObject({ code: 'PUBLISH_NOT_FULL_SHARE', message: expect.not.stringContaining('wm/pull-from') });
      const refused = await publish().catch((error: Error) => error) as Error;
      expect(refused.message).toContain('one that has been published already or has expired');
      await expect(agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name), 'a queued publish says the same')
        .rejects.toMatchObject({ code: 'PUBLISH_NOT_FULL_SHARE', message: refused.message });
      expect(agent.publishFromSharedMemory).not.toHaveBeenCalled();
    } finally { await store.close(); }
  });

  it.each([
    ['another chain', otherChain], ['another chain and contract', otherChainAndContract], ['another contract', otherDeployment],
  ])('a queued publish of an asset for %s records the refusal and the advice in its job', async (_case, { target, refusal, advice }) => {
    const { store, agent } = await staleSeal(target, 'shared');
    const send = vi.spyOn(agent.publisher, 'publish');
    const queue = new TripleStoreAsyncLiftPublisher(store, { knowledgeAssetVmPublishHandler: {
      preflight: ({ request }) => agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
      execute: ({ request, publishOptions }) => agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
    } });
    try {
      const jobId = await queue.enqueueKnowledgeAssetVmPublish(await agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name));
      await queue.processNext('wallet');
      const job = await queue.getStatus(jobId);
      expect(job).toMatchObject({ status: 'failed', failure: { code: 'publish_intent_stale', failedFromState: 'validated', retryable: false } });
      expect(job!.failure!.message).toContain(refusal);
      expect(job!.failure!.message).toContain(advice);
      expect(job).not.toHaveProperty('broadcast');
      expect(send).not.toHaveBeenCalled();
    } finally { await store.close(); }
  });
});

describe('queued publication rejects stale work before transaction execution', () => {
  function host(history: unknown, shared = true): DKGAgent {
    const store = new OxigraphStore();
    onTestFinished(() => store.close());
    return Object.setPrototypeOf({ config: confirmedPublicationCatalogConfigV1(false), chain: {}, writeLocks: new Map(),
      store,
      assertion: { history: vi.fn(async () => history) },
      publisher: { hasSwmShareComplete: vi.fn(async () => shared), publish: vi.fn() },
    }, PublishMethods.prototype) as DKGAgent;
  }
  it.each([
    { history: undefined, reason: 'lifecycle record is no longer available' },
    { history: { swmCurrentAssertion: prior }, reason: 'SWM pointer is' },
    { history: { wmCurrentAssertion: prior }, reason: 'WM pointer is' },
    { history: { vmCurrentAssertion: 'ef'.repeat(32) }, reason: 'VM pointer is' },
  ])('refuses stale intent: $reason', async ({ history, reason }) => {
    const agent = host(history);
    await expect(VmPublishIntentMethods.prototype.preflightQueuedKnowledgeAssetVmPublishExecution.call(agent, queued))
      .rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining(reason) });
    expect(agent.publisher.publish).not.toHaveBeenCalled();
  });
  it('refuses a retired share marker before loading queued content', async () => {
    const agent = host({}, false);
    await expect(VmPublishIntentMethods.prototype.preflightQueuedKnowledgeAssetVmPublishExecution.call(agent, queued))
      .rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining('full-share marker is no longer active') });
    expect(agent.publisher.publish).not.toHaveBeenCalled();
  });
  it.each([
    { request: { ...queued, sealMerkleRoot: `0x${prior}` }, content: quads, reason: 'inconsistent seal roots' },
    { request: queued, content: [], reason: 'No queued shared-memory snapshot' },
    { request: { ...queued, publicTripleCount: 2 }, content: quads, reason: 'triple-count mismatch' },
  ])('refuses malformed queued execution: $reason', async ({ request, content, reason }) => {
    const agent = host({});
    await stageShareOfQueuedPublish(agent.store, queued, quads);
    await expect(QueuedVmPublishMethods.prototype.publishQueuedKnowledgeAssetVmPublish.call(agent,
      request as KnowledgeAssetVmPublishRequest, { contextGraphId, quads: content } as PublishOptions))
      .rejects.toThrow(reason);
    expect(agent.publisher.publish).not.toHaveBeenCalled();
  });
});
