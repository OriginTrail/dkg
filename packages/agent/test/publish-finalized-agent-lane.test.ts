import { confirmedPublicationCatalogConfigV1 } from './support/confirmed-publication-harness.js';
import { ethers } from 'ethers';
import * as publisherApi from '@origintrail-official/dkg-publisher';
import { describe, expect, it, vi } from 'vitest';
import {
  ASSERTION_SEAL_PREDICATES, buildAssertionSealQuads, buildAuthorAttestationTypedData,
  contextGraphAssertionUri,
  contextGraphSharedMemoryUri,
  assertionLifecycleUri,
  contextGraphMetaUri,
  GRAPH_KA_CONTENT_SCOPE_VERSION,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  KA_ID_PRED,
  VM_CURRENT_ASSERTION_PRED,
  computeFlatKCRootV10,
} from '@origintrail-official/dkg-publisher';
import { resolveSignedFinalizeAuthor } from '../src/assertion-finalize-lifecycle.js';
import { DKGAgent } from '../src/dkg-agent.js';
import {
  namedSharedMemoryScopeForFinalizedLifecycle,
  sharedMemoryScopeForFinalizedLifecycle,
} from '../src/finalized-lifecycle-scope.js';

const DEFAULT_AGENT = `0x${'11'.repeat(20)}`;
// The confirmed-publication hook enters RFC-64's canonical control plane, so
// this fixture must use the same owner/slug identity as a registered CG.
const CG = `${DEFAULT_AGENT}/publish-agent-lane`;
const NAME = 'asset';
const AGENT_B = `0x${'22'.repeat(20)}`;
const ROOT = 'urn:test:agent-b-root';
const DEPLOYMENT = `0x${'cc'.repeat(20)}`;
const RESERVED_KA_ID = (BigInt(AGENT_B) << 96n) | 1n;
function stubHead(agent: any) {
  Object.defineProperty(agent, 'assertion', { configurable: true, value: {
    history: async () => ({ events: [{ type: 'promoted', shareOperationId: 'share-1' }] }),
  } });
  agent.publisher.withPinnedAssertionPublish = (...args: any[]) => args[5](() =>
    agent.publisher.clearSwmShareComplete(...args.slice(0, 4)));
  const spy = vi.spyOn(publisherApi, 'resolveKnowledgeAssetWorkspaceHead');
  spy.mockReset();
  const head = { assertionVersion: '1', shareOperationId: 'share-2', publisherPeerId: 'test-peer',
    access: { kind: 'persisted', accessPolicy: 'public', allowedPeers: [] },
    operationAliases: [{ shareOperationId: 'share-2' }, { shareOperationId: 'share-1' }] } as publisherApi.KnowledgeAssetWorkspaceHead;
  return spy.mockResolvedValueOnce(head).mockResolvedValueOnce(head);
}
const KA_UAL = `did:dkg:hardhat:31337/${AGENT_B}/1`;
const PUBLIC_QUAD: Quad = {
  subject: ROOT,
  predicate: 'http://schema.org/name',
  object: '"B lane"',
  graph: '',
};
const MERKLE = computeFlatKCRootV10([PUBLIC_QUAD], []);

function buildGraphSeal(
  assertionUri: string,
  reservedKaId: bigint = RESERVED_KA_ID,
  authorAddress = AGENT_B, kaUal = KA_UAL,
): Quad[] {
  return buildAssertionSealQuads({
    assertionUri,
    metaGraph: contextGraphMetaUri(CG),
    merkleRoot: MERKLE,
    authorAddress,
    authorAttestationR: new Uint8Array(32).fill(1),
    authorAttestationVS: new Uint8Array(32).fill(2),
    authorSchemeVersion: 1,
    chainId: 31337n,
    kav10Address: DEPLOYMENT,
    reservedKaId,
    finalizedAtIso: '2026-01-01T00:00:00.000Z',
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    kaUal,
    assertionVersion: 1,
    publicTripleCount: 1,
    privateTripleCount: 0,
  }) as Quad[];
}

function makeLog() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

describe('DKGAgent publishFromFinalizedAssertion agent lane', () => {
  it('derives finalized SWM scope in the neutral lifecycle boundary', () => {
    expect(sharedMemoryScopeForFinalizedLifecycle(AGENT_B, undefined)).toEqual({
      kind: 'complete-family',
    });
    expect(sharedMemoryScopeForFinalizedLifecycle(AGENT_B, 1n)).toEqual({
      kind: 'named-lifecycle',
      identity: { agentAddress: AGENT_B, kaNumber: 1n },
    });
    expect(sharedMemoryScopeForFinalizedLifecycle(AGENT_B, RESERVED_KA_ID)).toEqual({
      kind: 'named-lifecycle',
      identity: { agentAddress: AGENT_B, kaNumber: 1n },
    });
    expect(namedSharedMemoryScopeForFinalizedLifecycle(AGENT_B, RESERVED_KA_ID)).toEqual({
      kind: 'named-lifecycle',
      identity: { agentAddress: AGENT_B, kaNumber: 1n },
    });
    expect(() => sharedMemoryScopeForFinalizedLifecycle(DEFAULT_AGENT, RESERVED_KA_ID))
      .toThrow(/not in author .* namespace/);
  });

  it('reads finalized assertions from the explicitly selected non-default agent lane', async () => {
    const store = new OxigraphStore();
    const assertionUri = contextGraphAssertionUri(CG, AGENT_B, NAME);
    const exactGraph = `${contextGraphSharedMemoryUri(CG)}/${AGENT_B}/1`;
    await store.insert([
      ...buildGraphSeal(assertionUri),
      { ...PUBLIC_QUAD, graph: exactGraph },
    ]);

    const markerCalls: Array<{
      contextGraphId: string;
      name: string;
      agentAddress: string;
      subGraphName?: string;
    }> = [];
    const publishCalls: Array<{ contextGraphId: string; selection: any; opts: any }> = [];
    const remainingClearCalls: any[][] = [];
    const rfc64SwmInventoryRemovalCalls: any[] = [];
    const warnings: string[] = [];

    const agent = Object.create(DKGAgent.prototype) as any;
    agent.store = store;
    agent.config = confirmedPublicationCatalogConfigV1();
    agent.chain = {};
    agent.defaultAgentAddress = DEFAULT_AGENT;
    Object.defineProperty(agent, 'peerId', {
      value: '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6',
      configurable: true,
    });
    agent.log = {
      ...makeLog(),
      warn: (_ctx: unknown, message: string) => { warnings.push(message); },
    };
    agent.publisher = {
      hasSwmShareComplete: async (
        contextGraphId: string,
        name: string,
        agentAddress: string,
        subGraphName?: string,
      ) => {
        markerCalls.push({ contextGraphId, name, agentAddress, subGraphName });
        return agentAddress === AGENT_B;
      },
      clearSwmShareComplete: async () => {},
      clearRemainingSharedMemory: async (...args: any[]) => { remainingClearCalls.push(args); },
    };
    agent.publishFromSharedMemory = async (contextGraphId: string, selection: any, opts: any) => {
      publishCalls.push({ contextGraphId, selection, opts });
      return {
        kaId: RESERVED_KA_ID,
        ual: 'did:dkg:test/31337/1',
        merkleRoot: MERKLE,
        kaManifest: [],
        status: 'confirmed',
        publicQuads: [],
      };
    };
    agent.commitRfc64ConfirmedInventoryRemovalV1 = async (input: any) => {
      rfc64SwmInventoryRemovalCalls.push(input);
      throw new Error('simulated escaped RFC-64 SWM inventory removal failure');
    };
    // Keep the public catalog obligation active so the simulated removal failure is exercised.
    agent.resolveRfc64CatalogAuthoringLaneV1 = () => ({
      kind: 'public', projectionTargetPolicy: 'exact-replacement', acceptsFinalizedVmRepair: false,
    });

    // GH#1778 — a genuinely absent name still yields "is not finalized":
    // resolveAssertionAuthor finds no seal, returns undefined, and the caller
    // falls back to its own address. (Before #1778, publishing NAME itself
    // without an explicit agentAddress failed here; it now auto-resolves the
    // sole author AGENT_B — covered by publish-foreign-author-resolution.test.ts.)
    await expect(agent.publishFromFinalizedAssertion(CG, 'no-such-name')).rejects.toThrow(/is not finalized/);

    const deploymentReads: string[] = [];
    agent.chain.getEvmChainId = async () => { deploymentReads.push('chain'); return 31337n; };
    agent.chain.getKnowledgeAssetsLifecycleAddress = async () => { deploymentReads.push('contract'); return DEPLOYMENT; };
    const signed = (merkleRoot: Uint8Array, kav10Address = DEPLOYMENT) => {
      const data = buildAuthorAttestationTypedData({
        chainId: 31337n, kav10Address, merkleRoot, authorAddress: AGENT_B,
        reservedKaId: RESERVED_KA_ID, schemeVersion: 1,
      });
      return ethers.TypedDataEncoder.hash(data.domain, data.types, data.message);
    };
    await expect(agent.publishFromFinalizedAssertion(CG, NAME, {
      agentAddress: AGENT_B, expectedAuthorDigest: undefined,
    })).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
    await expect(agent.publishFromFinalizedAssertion(CG, NAME, {
      agentAddress: AGENT_B, expectedShareOperationId: 'share-1', expectedAuthorDigest: signed(MERKLE, AGENT_B),
    })).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
    await expect(agent.publishFromFinalizedAssertion(CG, NAME, {
      agentAddress: AGENT_B, expectedShareOperationId: 'share-1', expectedAuthorDigest: signed(new Uint8Array(32).fill(23)),
    })).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining('Signed author digest changed') });
    expect(publishCalls).toHaveLength(0);
    expect(markerCalls).toHaveLength(0);
    expect(deploymentReads).toEqual([]);
    stubHead(agent);
    const verify = vi.fn(async () => {});
    agent.publisher.stageKnowledgeAssetSharedWorkingMemoryV1 = verify;
    const observe = vi.spyOn(agent, 'observeRfc64ConfirmedVmV1');
    const result = await agent.publishFromFinalizedAssertion(CG, NAME, {
      agentAddress: AGENT_B, expectedShareOperationId: 'share-1', expectedAuthorDigest: signed(MERKLE),
      clearSharedMemoryAfter: true,
    });

    expect(verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      contextGraphId: CG, shareOperationId: 'share-1', reuseExistingOperation: 'verify-only',
    }));
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ shareOperationId: 'share-1' }));
    expect(deploymentReads).toEqual(['chain', 'contract']);
    expect(result.assertionUri).toBe(assertionUri);
    expect(markerCalls).toEqual(Array(2).fill({
      contextGraphId: CG,
      name: NAME,
      agentAddress: AGENT_B,
      subGraphName: undefined,
    }));
    expect(publishCalls).toHaveLength(1);
    expect(publishCalls[0]).toMatchObject({
      contextGraphId: CG,
      selection: 'all',
    });
    expect(publishCalls[0]?.opts).toMatchObject({
      reservedKaId: RESERVED_KA_ID,
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      kaUal: KA_UAL,
      assertionVersion: '1',
      publicTripleCount: 1,
      privateTripleCount: 0,
      sharedMemoryScope: {
        kind: 'named-lifecycle',
        identity: { agentAddress: AGENT_B, kaNumber: 1n },
      },
      precomputedAttestation: {
        expectedMerkleRoot: MERKLE,
        authorAddress: AGENT_B,
        schemeVersion: 1,
        reservedKaId: RESERVED_KA_ID,
      },
    });
    expect(publishCalls[0]?.opts).not.toHaveProperty('clearSharedMemoryAfter');
    expect(remainingClearCalls).toHaveLength(1);
    expect(remainingClearCalls[0].slice(0, 2)).toEqual([CG, undefined]);
    expect(result.status).toBe('confirmed');
    // This explicitly disabled fixture owes no catalog work. Enabled delayed
    // removal and persistent failure are covered by native placement tests.
    expect(rfc64SwmInventoryRemovalCalls).toEqual([]);
    expect(warnings).not.toEqual(expect.arrayContaining([
      expect.stringContaining('simulated escaped RFC-64 SWM inventory removal failure'),
    ]));
  });

  it('maps an empty exact KA graph to the mint no-data precondition', async () => {
    const store = new OxigraphStore();
    const assertionUri = contextGraphAssertionUri(CG, AGENT_B, NAME);
    await store.insert(buildGraphSeal(assertionUri));

    const agent = Object.create(DKGAgent.prototype) as any;
    agent.store = store;
    agent.config = confirmedPublicationCatalogConfigV1();
    agent.chain = {};
    agent.defaultAgentAddress = AGENT_B;
    Object.defineProperty(agent, 'peerId', { value: 'peer-source-empty', configurable: true });
    agent.log = makeLog();
    agent.publisher = {
      hasSwmShareComplete: async () => true,
    };
    agent.publishFromSharedMemory = async () => {
      throw new Error('publish should not be called for an empty source');
    };

    let thrown: any;
    try {
      await agent.publishFromFinalizedAssertion(CG, NAME, { agentAddress: AGENT_B });
    } catch (error) {
      thrown = error;
    }
    expect(thrown?.message).toMatch(/No quads in shared memory/);
  });

  it('keeps an older finalized legacy-bucket share read-only', async () => {
    const store = new OxigraphStore();
    const assertionUri = contextGraphAssertionUri(CG, AGENT_B, NAME);
    const swmGraph = contextGraphSharedMemoryUri(CG);
    const legacyQuad: Quad = {
      subject: ROOT,
      predicate: 'http://schema.org/name',
      object: '"legacy finalized share"',
      graph: swmGraph,
    };
    await store.insert([
      ...buildAssertionSealQuads({
        assertionUri,
        metaGraph: contextGraphMetaUri(CG),
        merkleRoot: MERKLE,
        authorAddress: AGENT_B,
        authorAttestationR: new Uint8Array(32).fill(1),
        authorAttestationVS: new Uint8Array(32).fill(2),
        authorSchemeVersion: 1,
        chainId: 31337n,
        kav10Address: AGENT_B,
        reservedKaId: RESERVED_KA_ID,
        finalizedAtIso: '2026-01-01T00:00:00.000Z',
        rootEntities: [ROOT],
      }) as Quad[],
      legacyQuad,
    ]);

    let publishCalls = 0;
    const agent = Object.create(DKGAgent.prototype) as any;
    agent.store = store;
    agent.config = confirmedPublicationCatalogConfigV1();
    agent.chain = {};
    agent.defaultAgentAddress = AGENT_B;
    Object.defineProperty(agent, 'peerId', { value: 'peer-legacy-finalized', configurable: true });
    agent.log = makeLog();
    agent.publisher = {
      hasSwmShareComplete: async () => true,
    };
    agent.publishFromSharedMemory = async () => {
      publishCalls += 1;
      throw new Error('legacy publish must not run');
    };

    await expect(
      agent.publishFromFinalizedAssertion(CG, NAME, { agentAddress: AGENT_B }),
    ).rejects.toMatchObject({ code: 'LEGACY_KA_READ_ONLY' });
    expect(publishCalls).toBe(0);
    const legacy = await store.query(`ASK { GRAPH <${swmGraph}> { <${ROOT}> ?p ?o } }`);
    expect(legacy).toMatchObject({ type: 'boolean', value: true });
  });

  it.each([true, false])('cleans only the finalized named lifecycle after a confirmed update, stamped seal %s', async stamped => {
    const store = new OxigraphStore();
    const assertionUri = contextGraphAssertionUri(CG, AGENT_B, NAME);
    const metaGraph = contextGraphMetaUri(CG);
    const lifecycleUri = assertionLifecycleUri(CG, AGENT_B, NAME);
    const swmGraph = contextGraphSharedMemoryUri(CG);
    const namedGraph = `${swmGraph}/${AGENT_B}/1`;
    const unrelatedLegacyQuad: Quad = {
      subject: ROOT,
      predicate: 'http://schema.org/name',
      object: '"unrelated legacy bucket"',
      graph: swmGraph,
    };
    await store.insert([
      ...buildGraphSeal(assertionUri).filter(row => stamped || row.predicate !== ASSERTION_SEAL_PREDICATES.RESERVED_KA_ID),
      { subject: lifecycleUri, predicate: VM_CURRENT_ASSERTION_PRED, object: '"prior"', graph: metaGraph },
      { subject: lifecycleUri, predicate: KA_ID_PRED, object: '"1"', graph: metaGraph },
      { ...PUBLIC_QUAD, graph: namedGraph },
      unrelatedLegacyQuad,
    ]);

    const cleanupCalls: any[][] = [];
    const updateCalls: any[][] = [];
    const agent = Object.create(DKGAgent.prototype) as any;
    agent.store = store;
    agent.config = confirmedPublicationCatalogConfigV1();
    agent.chain = {};
    agent.defaultAgentAddress = AGENT_B;
    Object.defineProperty(agent, 'peerId', { value: 'peer-update', configurable: true });
    agent.log = makeLog();
    agent.publisher = {
      hasSwmShareComplete: async () => true,
      clearPublishedKnowledgeAssetSwm: async (...args: any[]) => {
        cleanupCalls.push(args);
        await store.dropGraph(namedGraph);
      },
      clearSwmShareComplete: async () => {},
    };
    agent._buildPrecomputedUpdateAttestationForSeal = async () => ({
      expectedNewMerkleRoot: MERKLE,
      authorAddress: AGENT_B,
      signature: { r: new Uint8Array(32), vs: new Uint8Array(32) },
      schemeVersion: 1,
    });
    agent.update = async (...args: any[]) => {
      updateCalls.push(args);
      return {
        kaId: RESERVED_KA_ID,
        ual: 'did:dkg:test/update/1',
        merkleRoot: MERKLE,
        kaManifest: [],
        status: 'confirmed',
        publicQuads: [],
      };
    };

    if (!stamped) agent.config = { ...agent.config, rfc64CatalogActivation: { enabled: false } };
    const typed = buildAuthorAttestationTypedData({ chainId: 31337n, kav10Address: DEPLOYMENT,
      merkleRoot: MERKLE, authorAddress: AGENT_B, reservedKaId: RESERVED_KA_ID, schemeVersion: 1 });
    const expectedAuthorDigest = ethers.TypedDataEncoder.hash(typed.domain, typed.types, typed.message);
    await expect(agent.publishFromFinalizedAssertion(CG, NAME, { agentAddress: AGENT_B, expectedShareOperationId: 'share-1', expectedAuthorDigest: ethers.ZeroHash }))
      .rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
    expect(updateCalls).toHaveLength(0);
    stubHead(agent);
    await expect(agent.publishFromFinalizedAssertion(CG, NAME, {
      agentAddress: AGENT_B, expectedShareOperationId: 'old-mint', expectedAuthorDigest,
    })).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
    expect(updateCalls).toHaveLength(0);
    stubHead(agent);
    const result = await agent.publishFromFinalizedAssertion(CG, NAME, {
      agentAddress: AGENT_B, expectedShareOperationId: 'share-1', expectedAuthorDigest,
    });

    expect(result.status).toBe('confirmed');
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].slice(0, 2)).toEqual([RESERVED_KA_ID, CG]);
    expect(updateCalls[0][2]).toEqual([PUBLIC_QUAD]);
    expect(updateCalls[0][4]).toMatchObject({
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      kaUal: KA_UAL,
      assertionVersion: '1',
      publicTripleCount: 1,
      privateTripleCount: 0,
    });
    expect(cleanupCalls).toHaveLength(1);
    expect(cleanupCalls[0][0]).toBe(CG);
    expect(cleanupCalls[0][1]).toEqual({
      kind: 'named-lifecycle',
      identity: { agentAddress: AGENT_B, kaNumber: 1n },
    });
    expect(cleanupCalls[0][2]).toBeUndefined();
    expect(cleanupCalls[0][4]).toBe(KA_UAL);
    // The cleanup is bounded by the assertion version this update confirmed.
    expect(cleanupCalls[0][5]).toBe('1');
    const legacy = await store.query(`ASK { GRAPH <${swmGraph}> { <${ROOT}> ?p ?o } }`);
    const canonical = await store.query(`ASK { GRAPH <${namedGraph}> { <${ROOT}> ?p ?o } }`);
    expect(legacy).toMatchObject({ type: 'boolean', value: true });
    expect(canonical).toMatchObject({ type: 'boolean', value: false });
  });

  it('rejects a finalized seal whose packed KA id belongs to another author namespace', async () => {
    const store = new OxigraphStore();
    const assertionUri = contextGraphAssertionUri(CG, AGENT_B, NAME);
    const mismatchedReservedKaId = (BigInt(DEFAULT_AGENT) << 96n) | 1n;
    await store.insert(buildGraphSeal(assertionUri, mismatchedReservedKaId));

    let swmLoads = 0;
    let publishes = 0;
    const agent = Object.create(DKGAgent.prototype) as any;
    agent.store = store;
    agent.config = confirmedPublicationCatalogConfigV1();
    agent.chain = {};
    agent.defaultAgentAddress = AGENT_B;
    Object.defineProperty(agent, 'peerId', { value: 'peer-namespace', configurable: true });
    agent.log = makeLog();
    agent.publisher = {
      hasSwmShareComplete: async () => true,
    };
    agent._loadSelectedSWMQuads = async () => {
      swmLoads += 1;
      return [];
    };
    agent.publishFromSharedMemory = async () => {
      publishes += 1;
      throw new Error('publish must not run');
    };

    await expect(
      agent.publishFromFinalizedAssertion(CG, NAME, { agentAddress: AGENT_B }),
    ).rejects.toThrow(/does not match UAL-derived kaId/i);
    expect(swmLoads).toBe(0);
    expect(publishes).toBe(0);
  });
});

it.each([undefined, 'notes'])('resolves only the signed reservation in the exact scope %s', async subGraphName => {
  const store = new OxigraphStore();
  const upper = '0x' + 'AB'.repeat(20);
  const address = upper.toLowerCase();
  const reservedKaId = (BigInt(address) << 96n) | 7n;
  const seed = async (author: string, number = 7) => {
    const subject = assertionLifecycleUri(CG, author, NAME, subGraphName);
    const graph = contextGraphMetaUri(CG);
    await store.insert([
      { subject, graph, predicate: KA_ID_PRED, object: `"${number}"^^<http://www.w3.org/2001/XMLSchema#integer>` },
      { subject, graph, predicate: 'http://dkg.io/ontology/assertionName', object: JSON.stringify(NAME) },
    ]);
  };
  const select = (slot: bigint, agentAddress?: string) => resolveSignedFinalizeAuthor(store, CG, NAME, DEFAULT_AGENT, {
    subGraphName, agentAddress, preSignedAuthorAttestation: { address, reservedKaId: slot,
      signature: { r: new Uint8Array(32), vs: new Uint8Array(32) } },
  });
  expect(await select(reservedKaId)).toBe(DEFAULT_AGENT);
  const graph = contextGraphMetaUri(CG);
  const subject = assertionLifecycleUri(CG, address, NAME, subGraphName);
  const marker = { subject, graph, predicate: 'http://dkg.io/ontology/assertionName', object: JSON.stringify(NAME) };
  await store.insert([marker]);
  expect(await select(reservedKaId, address)).toBe(address);
  const invalid = { subject, graph, predicate: KA_ID_PRED, object: '"invalid"' };
  await store.insert([invalid]);
  await expect(select(reservedKaId, address)).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
  await store.delete([invalid, marker]);
  await seed(upper);
  expect(await select(reservedKaId)).toBe(upper);
  expect(await select(reservedKaId + 1n)).toBe(DEFAULT_AGENT);
  expect(await select(reservedKaId, DEFAULT_AGENT)).toBe(DEFAULT_AGENT);
  expect(await select(reservedKaId, address)).toBe(upper);
  const state = 'http://dkg.io/ontology/state';
  const open = { subject: assertionLifecycleUri(CG, DEFAULT_AGENT, NAME, subGraphName), graph, predicate: state, object: '"created"' };
  const discarded = { ...open, subject: assertionLifecycleUri(CG, upper, NAME, subGraphName), object: '"discarded"' };
  await store.insert([open, discarded]);
  expect(await select(reservedKaId)).toBe(DEFAULT_AGENT);
  await store.delete([discarded]);
  await store.insert([{ ...discarded, object: '"finalized"' }]);
  expect(await select(reservedKaId)).toBe(upper);
  await seed(address, 8);
  expect(await select(reservedKaId, upper)).toBe(upper);
  expect(await select(reservedKaId + 1n, address)).toBe(address);
  expect(await select(reservedKaId)).toBe(upper);
  expect(await select(reservedKaId + 1n)).toBe(address);
  await store.deleteByPattern({ graph, subject, predicate: KA_ID_PRED });
  await seed(address);
  await expect(select(reservedKaId, upper)).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
  await expect(select(reservedKaId)).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
});

it.each(['sole', 'distinct', 'duplicate'])('checks only the pinned wallet reservation with %s historical slots', async mode => {
  const address = '0x' + 'ab'.repeat(20);
  const stored = '0x' + 'AB'.repeat(20);
  const graph = contextGraphMetaUri(CG);
  const reservedKaId = (BigInt(address) << 96n) | 7n;
  const store = new OxigraphStore();
  const seed = (author: string, number: number) => {
    const subject = assertionLifecycleUri(CG, author, NAME);
    return store.insert([
      { graph, subject, predicate: KA_ID_PRED, object: `"${number}"^^<http://www.w3.org/2001/XMLSchema#integer>` },
      { graph, subject, predicate: 'http://dkg.io/ontology/assertionName', object: JSON.stringify(NAME) },
    ]);
  };
  try {
    await seed(stored, 7);
    if (mode !== 'sole') await seed(address, mode === 'distinct' ? 8 : 7);
    await store.insert(buildGraphSeal(contextGraphAssertionUri(CG, stored, NAME), reservedKaId, address,
      `did:dkg:hardhat:31337/${address}/7`));
    const typed = buildAuthorAttestationTypedData({ chainId: 31337n, kav10Address: DEPLOYMENT, merkleRoot: MERKLE,
      authorAddress: address, reservedKaId, schemeVersion: 1 });
    const expectedAuthorDigest = ethers.TypedDataEncoder.hash(typed.domain, typed.types, typed.message);
    const agent = Object.create(DKGAgent.prototype) as any;
    const marker = vi.fn().mockResolvedValue(false);
    Object.assign(agent, { store, config: confirmedPublicationCatalogConfigV1(), chain: {},
      publisher: { hasSwmShareComplete: marker }, log: makeLog() });
    const pending = agent.publishFromFinalizedAssertion(CG, NAME, {
      agentAddress: address, expectedShareOperationId: 'share-1', expectedAuthorDigest,
    });
    if (mode === 'duplicate') {
      await expect(pending).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
      expect(marker).not.toHaveBeenCalled();
    } else {
      await expect(pending).rejects.toThrow(/not a complete full share/);
      expect(marker).toHaveBeenCalledWith(CG, NAME, stored, undefined);
    }
  } finally { await store.close(); }
});
