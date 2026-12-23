import { VmPublishIntentMethods } from '../src/vm-publish-intent.js';
import { FinalizedVmPublishMethods } from '../src/vm-publish-finalized.js';
import { afterConfirmedGraphScopedVmPublishV1 } from '../src/internal/confirmed-publish-tail.js';
import { ConfirmedCatalogObligationErrorV1 } from '../src/confirmed-catalog-obligation-error.js';
import { validateVmPublishDeployment } from '../src/vm-publish-workflow.js';
import { QueuedVmPublishMethods } from '../src/vm-publish-queued.js';
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { createOperationContext, GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, assertionLifecycleUri, buildAssertionSealQuads, buildAuthorAttestationTypedData, createGraphKnowledgeAssetScope,
  contextGraphAssertionUri, contextGraphLayerUri, contextGraphMetaUri, type AssertionSeal } from '@origintrail-official/dkg-core';
import { GraphManager, PrivateContentStore, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { VM_CURRENT_ASSERTION_PRED, computeFlatKCRootV10, computePrivateRootV10, type KnowledgeAssetVmPublishRequest,
  type PublishOptions, type PublishResult } from '@origintrail-official/dkg-publisher';
import type { DKGAgent } from '../src/dkg-agent.js';
import { resolveCuratedV2CatalogCapability, PublishMethods } from '../src/dkg-agent-publish.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { confirmedPublicationCatalogConfigV1 } from './support/confirmed-publication-harness.js';
import { createPromotionAgentForTest } from './_helpers/promotion-agent.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';

const author = `0x${'11'.repeat(20)}`;
const kaId = (BigInt(author) << 96n) | 7n;
const ual = `did:dkg:evm:31337/${author}/7`;
const contextGraphId = 'workflow';
const name = 'asset';
const quads: Quad[] = [{ subject: 'urn:asset', predicate: 'urn:label', object: '"new"', graph: '' }];
const root = computeFlatKCRootV10(quads, []);
const prior = 'cd'.repeat(32);
const seal: AssertionSeal = {
  merkleRoot: root, authorAddress: author, authorAttestationR: new Uint8Array(32).fill(1),
  authorAttestationVS: new Uint8Array(32).fill(2), authorSchemeVersion: 1,
  chainId: 31337n, kav10Address: author, reservedKaId: kaId, finalizedAtIso: '2026-01-01T00:00:00.000Z',
  contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: ual, assertionVersion: 2,
  publicTripleCount: 1, privateTripleCount: 0,
};
const queued: KnowledgeAssetVmPublishRequest = {
  contextGraphId, name, agentAddress: author, shareOperationId: 'share', roots: [],
  contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: ual, assertionVersion: '2',
  publicTripleCount: 1, privateTripleCount: 0, vmCurrentAssertion: prior,
  seal: { merkleRoot: ethers.hexlify(root) as `0x${string}`, authorAddress: author as `0x${string}`,
    schemeVersion: 1, reservedKaId: `${kaId}`,
    signature: { r: ethers.hexlify(seal.authorAttestationR) as `0x${string}`, vs: ethers.hexlify(seal.authorAttestationVS) as `0x${string}` } },
  sealChainId: '31337', sealKav10Address: author as `0x${string}`, sealFinalizedAtIso: seal.finalizedAtIso,
  sealMerkleRoot: ethers.hexlify(root) as `0x${string}`, intentKey: `sha256:${'ab'.repeat(32)}`,
};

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
    const attestation = { expectedMerkleRoot: root, authorAddress: author,
      signature: { r: seal.authorAttestationR, vs: seal.authorAttestationVS }, schemeVersion: 1 };
    const result: PublishResult = { kaId, ual, merkleRoot: root, kaManifest: [], status: 'confirmed',
      onChainResult: { txHash: '0xtx', blockNumber: 10, blockTimestamp: 0, batchId: kaId,
        startKAId: kaId, endKAId: kaId, publisherAddress: author } };
    const update = vi.fn(async () => result);
    const buildAttestation = vi.fn(async () => attestation);
    const host = Object.setPrototypeOf({
      store, chain: {}, peerId: 'peer', defaultAgentAddress: author, writeLocks: new Map(),
      config: confirmedPublicationCatalogConfigV1(false),
      log: { warn, info: vi.fn() }, gossip: { publish: vi.fn(async () => {}) },
      publisher: { hasSwmShareComplete: async () => true, clearPublishedKnowledgeAssetSwm: clear,
        clearSwmShareComplete: marker, clearRemainingSharedMemory: remainingClear },
      resolveFinalizedAssertionPublishAuthor: async () => author,
      _loadSelectedSWMQuads: async () => quads,
      _buildPrecomputedUpdateAttestationForSeal: buildAttestation,
      update, retireLegacySwmAfterVerifiedVmTwin: async () => {},
      observeRfc64ConfirmedVmV1: async () => {},
      publishedNamedKaVmLifecycleWriter: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) =>
        applyPublishedNamedKaVmLifecycle(store, input),
    }, PublishMethods.prototype) as unknown as DKGAgent;
    try {
      await store.insert([
        ...buildAssertionSealQuads({ ...seal, assertionUri: assertion, metaGraph: meta }),
        { subject: lifecycle, predicate: VM_CURRENT_ASSERTION_PRED, object: `"${prior}"`, graph: meta },
      ]);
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
      }, undefined, expect.any(Object), ual, '2');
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

describe.each(['direct', 'queued'] as const)('%s verifies both parts of the seal before update', mode => {
  const secret = [{ ...quads[0]!, predicate: 'urn:secret', object: '"private"' }];
  const privateRoot = computePrivateRootV10(secret)!;
  const combined = computeFlatKCRootV10(quads, [privateRoot]);
  const hex = ethers.hexlify(combined) as `0x${string}`;
  const sealed = { ...seal, merkleRoot: combined, privateMerkleRoot: privateRoot, privateTripleCount: 1 };
  const request: KnowledgeAssetVmPublishRequest = {
    ...queued, sealMerkleRoot: hex, seal: { ...queued.seal, merkleRoot: hex },
    privateTripleCount: 1, privateMerkleRoot: ethers.hexlify(privateRoot) as `0x${string}`,
  };

  it.each(['valid', 'public', 'private', 'missing private'] as const)('handles %s content', async scenario => {
    const store = new OxigraphStore();
    const publicPart = scenario === 'public' ? [{ ...quads[0]!, object: '"changed"' }] : quads;
    const privatePart = scenario === 'missing private' ? []
      : scenario === 'private' ? [{ ...secret[0]!, object: '"changed"' }] : secret;
    const update = vi.fn().mockRejectedValue(new Error('reached update'));
    const attest = vi.fn();
    const host = Object.setPrototypeOf({
      store, chain: {}, peerId: 'peer', defaultAgentAddress: author,
      config: confirmedPublicationCatalogConfigV1(false), log: { warn: vi.fn(), info: vi.fn() },
      publisher: { hasSwmShareComplete: async () => true },
      resolveFinalizedAssertionPublishAuthor: async () => author,
      _loadSelectedSWMQuads: async () => publicPart,
      _buildPrecomputedUpdateAttestationForSeal: attest, update,
    }, PublishMethods.prototype) as unknown as DKGAgent;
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
      const output = mode === 'direct'
        ? FinalizedVmPublishMethods.prototype.publishFromFinalizedAssertion.call(host, contextGraphId, name)
        : QueuedVmPublishMethods.prototype.publishQueuedKnowledgeAssetVmPublish.call(host, request, {
            contextGraphId, quads: publicPart.map(q => ({ ...q, graph: 'urn:swm' })),
            privateQuads: privatePart.map(q => ({ ...q, graph: 'urn:private' })),
          } as PublishOptions);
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
      store, config: confirmedPublicationCatalogConfigV1(false),
      resolveFinalizedAssertionPublishAuthor: async () => author,
      publisher: { publishFromSharedMemory, hasSwmShareComplete: async () => true }, update,
      chain: { getEvmChainId: async () => mismatch === 'chain' ? 100n : 31337n,
        getKnowledgeAssetsLifecycleAddress: async () => mismatch === 'deployment' ? `0x${'22'.repeat(20)}` : author },
    }, PublishMethods.prototype) as unknown as DKGAgent;
    try {
      await store.insert(buildAssertionSealQuads({ ...seal,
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

// The refusal tells the author how to replace the seal. These follow it through the real
// finalize, share, pull-from and discard, up to the publication itself.
describe.each(['chain', 'deployment'] as const)('recovery from a seal for another %s', moved => {
  const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
  const content = [{ subject: 'urn:asset', predicate: 'urn:label', object: '"new"' }];
  const target = moved === 'chain'
    ? { evmChainId: 100n, chainId: 'mock:100', kav10: author }
    : { evmChainId: 31337n, chainId: 'mock:31337', kav10: `0x${'22'.repeat(20)}` };

  /** An asset sealed for one deployment, on a node that has since moved to `target`. */
  async function staleSeal(shared: boolean) {
    const store = new OxigraphStore();
    const { agent } = await createPromotionAgentForTest(store, { agentAddress: wallet.address, peerId: 'peer' });
    const setChain = (at: typeof target) => {
      agent.chain = { chainId: at.chainId, getEvmChainId: async () => at.evmChainId,
        getKnowledgeAssetsLifecycleAddress: async () => at.kav10, hasContractCode: async () => false };
    };
    setChain({ evmChainId: 31337n, chainId: 'mock:31337', kav10: author });
    agent.kaNumberAllocator = makeTestKaNumberAllocator();
    agent.reconciledKaAuthors = new Set<string>();
    agent.localAgents = new Map();
    agent.resolveFinalizedAssertionPublishAuthor = async () => wallet.address;
    agent.publishFromSharedMemory = vi.fn().mockRejectedValue(new Error('reached publication'));
    const finalize = (): Promise<AssertionSeal> => agent.assertion.finalize(contextGraphId, name, {
      authorAgentAddress: wallet.address,
      authorSignTypedData: async (typed: ReturnType<typeof buildAuthorAttestationTypedData>) => {
        const signature = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
        return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
      },
    });
    const share = () => agent.assertion.promote(contextGraphId, name);
    const publish = () => (agent as DKGAgent).publishFromFinalizedAssertion(contextGraphId, name);
    await agent.assertion.create(contextGraphId, name);
    await agent.assertion.write(contextGraphId, name, content);
    await finalize();
    if (shared) await share();
    setChain(target);
    return { store, agent, finalize, share, publish };
  }

  it.each([true, false])('follows the advice to a seal for the new target (shared: %s)', async shared => {
    const { store, agent, finalize, share, publish } = await staleSeal(shared);
    try {
      const refusal = await publish().then(() => '', (error: Error) => error.message);
      expect(refusal).toContain(moved === 'chain' ? 'seal binds chainId=31337' : `seal binds KAv10=${author}`);
      if (shared) {
        expect(refusal).toContain('re-open the shared asset with wm/pull-from (layer "swm")');
        await agent.assertion.pullFrom(contextGraphId, name, 'swm');
      } else {
        expect(refusal).toContain('if it was never shared, discard the draft, create it again and write its content');
        await agent.assertion.discard(contextGraphId, name);
        await expect(agent.assertion.write(contextGraphId, name, content)).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_REQUIRED' });
        await agent.assertion.create(contextGraphId, name);
        await agent.assertion.write(contextGraphId, name, content);
      }
      expect(refusal).toMatch(/Then finalize, share and publish it\.$/);
      const resealed = await finalize();
      await share();

      await expect(publish()).rejects.toThrow('reached publication');
      expect(resealed).toMatchObject({ chainId: target.evmChainId, kav10Address: target.kav10 });
      const { precomputedAttestation: attestation, reservedKaId } = agent.publishFromSharedMemory.mock.calls[0]![2];
      const typed = buildAuthorAttestationTypedData({ chainId: target.evmChainId, kav10Address: target.kav10,
        merkleRoot: attestation.expectedMerkleRoot, authorAddress: wallet.address, reservedKaId, schemeVersion: attestation.schemeVersion });
      expect(ethers.verifyTypedData(typed.domain, typed.types, typed.message, ethers.Signature.from({
        r: ethers.hexlify(attestation.signature.r), yParityAndS: ethers.hexlify(attestation.signature.vs),
      }))).toBe(wallet.address);
    } finally { await store.close(); }
  });

  it.each([true, false])('finalizing again keeps the old seal, as the refusal says (shared: %s)', async shared => {
    const { store, agent, finalize, publish } = await staleSeal(shared);
    try {
      if (shared) await expect(finalize()).rejects.toMatchObject({ code: 'ASSERTION_EMPTY' });
      else await expect(finalize()).resolves.toMatchObject({ chainId: 31337n, kav10Address: author });
      await expect(publish()).rejects.toThrow('Finalizing again keeps this seal.');
      expect(agent.publishFromSharedMemory).not.toHaveBeenCalled();
    } finally { await store.close(); }
  });
});

describe('queued publication rejects stale work before transaction execution', () => {
  function host(history: unknown, shared = true): DKGAgent {
    return Object.setPrototypeOf({ config: confirmedPublicationCatalogConfigV1(false), chain: {},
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
    await expect(QueuedVmPublishMethods.prototype.publishQueuedKnowledgeAssetVmPublish.call(agent,
      request as KnowledgeAssetVmPublishRequest, { contextGraphId, quads: content } as PublishOptions))
      .rejects.toThrow(reason);
    expect(agent.publisher.publish).not.toHaveBeenCalled();
  });
});
