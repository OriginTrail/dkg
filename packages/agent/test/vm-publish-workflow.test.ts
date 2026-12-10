import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, assertionLifecycleUri, buildAssertionSealQuads,
  contextGraphAssertionUri, contextGraphLayerUri, contextGraphMetaUri, type AssertionSeal } from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { VM_CURRENT_ASSERTION_PRED, computeFlatKCRootV10, type KnowledgeAssetVmPublishRequest,
  type PublishOptions, type PublishResult } from '@origintrail-official/dkg-publisher';
import type { DKGAgent } from '../src/dkg-agent.js';
import { resolveCuratedV2CatalogCapability, PublishMethods } from '../src/dkg-agent-publish.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { confirmedPublicationCatalogConfigV1 } from './support/confirmed-publication-harness.js';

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

describe('shared named KA VM publication', () => {
  it('preserves the historical catalog capability export', async () => {
    const moved = await import('../src/vm-publish-workflow-helpers.js');
    expect(resolveCuratedV2CatalogCapability).toBe(moved.resolveCuratedV2CatalogCapability);
  });
  it.each(['direct', 'queued'] as const)('%s update stamps the same lifecycle, provenance and exact cleanup', async mode => {
    const store = new OxigraphStore();
    const lifecycle = assertionLifecycleUri(contextGraphId, author, name);
    const assertion = contextGraphAssertionUri(contextGraphId, author, name);
    const meta = contextGraphMetaUri(contextGraphId);
    const clear = vi.fn(async () => true); const marker = vi.fn(async () => {});
    const attestation = { expectedMerkleRoot: root, authorAddress: author,
      signature: { r: seal.authorAttestationR, vs: seal.authorAttestationVS }, schemeVersion: 1 };
    const result: PublishResult = { kaId, ual, merkleRoot: root, kaManifest: [], status: 'confirmed',
      onChainResult: { txHash: '0xtx', blockNumber: 10, blockTimestamp: 0, batchId: kaId,
        startKAId: kaId, endKAId: kaId, publisherAddress: author } };
    const update = vi.fn(async () => result);
    const host = Object.setPrototypeOf({
      store, chain: {}, peerId: 'peer', defaultAgentAddress: author,
      config: confirmedPublicationCatalogConfigV1(false),
      log: { warn: vi.fn(), info: vi.fn() }, gossip: { publish: vi.fn(async () => {}) },
      publisher: { hasSwmShareComplete: async () => true, clearPublishedKnowledgeAssetSwm: clear,
        clearSwmShareComplete: marker },
      resolveFinalizedAssertionPublishAuthor: async () => author,
      _loadSelectedSWMQuads: async () => quads,
      _buildPrecomputedUpdateAttestationForSeal: async () => attestation,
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
      const output = mode === 'direct'
        ? await host.publishFromFinalizedAssertion(contextGraphId, name)
        : await host.publishQueuedKnowledgeAssetVmPublish(queued, { contextGraphId, quads } as PublishOptions);
      expect(output.status).toBe('confirmed');
      expect(update).toHaveBeenCalledExactlyOnceWith(kaId, contextGraphId, quads, [], expect.objectContaining({
        precomputedUpdateAttestation: attestation, kaUal: ual, assertionVersion: '2', publicTripleCount: 1,
      }));
      expect(clear).toHaveBeenCalledExactlyOnceWith(contextGraphId, {
        kind: 'named-lifecycle', identity: { agentAddress: author, kaNumber: 7n },
      }, undefined, expect.any(Object), ual, '2');
      expect(marker).toHaveBeenCalledExactlyOnceWith(contextGraphId, name, author, undefined);
      const expectedVm = contextGraphLayerUri(contextGraphId, MemoryLayer.VerifiableMemory, author, 7n);
      expect(await store.query(`ASK { GRAPH <${meta}> {
        <${lifecycle}> <${VM_CURRENT_ASSERTION_PRED}> "${ethers.hexlify(root).slice(2)}" ;
          <http://dkg.io/ontology/state> "published" ;
          <http://dkg.io/ontology/memoryLayer> "VM" ;
          <http://dkg.io/ontology/assertionGraph> <${expectedVm}> ;
          <http://www.w3.org/ns/prov#wasRevisionOf> <${lifecycle}#assertion-${prior}> .
      } }`)).toMatchObject({ type: 'boolean', value: true });
    } finally { await store.close(); }
  });
});
