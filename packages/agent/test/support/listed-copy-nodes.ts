// SPDX-License-Identifier: Apache-2.0
/**
 * An author and members for the tests on shares that come through signed lists.
 *
 * Real: author signatures, inventory, catalog producer, the receiver with its
 * applied head, the files, the clean-up and the stores. Transport reads are in
 * the process.
 */
import { join } from 'node:path';

import {
  assertSignedAuthorCatalogHeadEnvelopeV1, computeControlSignatureVariantDigestHex, encodeCanonicalCgSharedPublicRootProjectionV1,
  computeSwmAuthorInventoryScopeDigestV1, contextGraphAssertionUri, contextGraphMetaUri, contextGraphSharedMemoryMetaUri,
  deriveCanonicalGraphScopedAuthorSealPlacementV1, type AssertionCoordinateV1, type AuthorCatalogScopeV1, type CatalogSealDeploymentProfileV1, type Digest32V1,
  type CanonicalGraphScopedAuthorSealV1, type SwmAuthorInventoryScopeV1, type TimestampMsV1,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import type { Quad } from '@origintrail-official/dkg-storage';
import { expect, onTestFinished, vi } from 'vitest';

import type { DKGAgent } from '../../src/index.js';
import { ListsBesideOpenPublishV1 } from '../../src/internal/lists-beside-open-publish.js';
import type { Rfc64PersistenceV1 } from '../../src/rfc64/persistence-v1.js';
import { Rfc64PublicCatalogNativeReceiverV1, type Rfc64PublicCatalogNativeReceiverOptionsV1 } from '../../src/rfc64/public-catalog-native-receiver-v1.js';
import { produceEmptyAuthorCatalogGenesisV1 } from '../../src/rfc64/author-catalog-producer.js';
import { produceDirectAuthorCatalogIssuerDelegationV1 } from '../../src/rfc64/public-catalog-issuer-delegation-v1.js';
import type { Rfc64PublicCatalogServiceV1 } from '../../src/rfc64/public-catalog-service-v1.js';
import { Rfc64PublicCatalogSuccessorProducerV1 } from '../../src/rfc64/public-catalog-successor-producer-v1.js';
import { RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_KIND_V1 } from '../../src/rfc64/public-catalog-transport-v1.js';
import { openLaneStore } from '../_helpers/lane-store.js';
import {
  AUTHOR, AUTHOR_WALLET, CONTEXT_GRAPH_ID, NATIVE_DEPLOYMENT, NETWORK_ID, PROJECTION_QUADS, authorSealV1, bootstrapConfigV1, seedDurableWorkspaceAssetV1,
  startRepairAgentV1,
} from './rfc64-local-catalog-repair-fixture.js';

export const SCOPE = Object.freeze({ networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID,
  governanceChainId: null, governanceContractAddress: null, ownershipTransitionDigest: null,
  subGraphName: null, authorAddress: AUTHOR, era: '0', bucketCount: '1',
}) as AuthorCatalogScopeV1;
export const INVENTORY_SCOPE = { networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID, governanceChainId: null,
  governanceContractAddress: null, ownershipTransitionDigest: null, subGraphName: null, authorAddress: AUTHOR, era: '0',
} as SwmAuthorInventoryScopeV1;
export const INVENTORY = computeSwmAuthorInventoryScopeDigestV1(INVENTORY_SCOPE);
export const graphOf = (n: number) => `did:dkg:context-graph:${CONTEXT_GRAPH_ID}/_shared_memory/${AUTHOR}/${n}`;
export const ualOf = (n: number) => `did:dkg:${NETWORK_ID}/${AUTHOR}/${n}`;
export const META = contextGraphMetaUri(CONTEXT_GRAPH_ID);
export const SHARED_META = contextGraphSharedMemoryMetaUri(CONTEXT_GRAPH_ID);
export const EXPIRES = '1893456000000' as TimestampMsV1;
export const DKG = 'http://dkg.io/ontology/';
export const UNSETTLED = 'urn:dkg:local:unconfirmed-publishes';
export const DAY = 24 * 60 * 60_000;
export const persistenceOf = (agent: DKGAgent) => (agent as unknown as { rfc64PersistenceV1: Rfc64PersistenceV1 }).rfc64PersistenceV1;
export const quad = (graph: string, subject: string, predicate: string, object: string): Quad => ({ graph, subject, predicate, object });
/** The content of asset `n`; its entity is one that no other asset has. */
export const contentOf = (n: number, text: string): Quad[] => [
  ...PROJECTION_QUADS.map(row => ({ ...row, subject: `https://example.org/${n}` })), quad('', `https://example.org/${n}`, 'https://schema.org/description', `"${text}"`)];
export const sealPlaceOf = (n: number) => deriveCanonicalGraphScopedAuthorSealPlacementV1({
  contextGraphId: CONTEXT_GRAPH_ID, subGraphName: null, authorAddress: AUTHOR, assertionCoordinate: `repair-${n}` as AssertionCoordinateV1,
});

export type Announcement = Parameters<Rfc64PublicCatalogNativeReceiverV1['synchronizeBoundedPublicRootCatalog']>[1];
export type Barrier = Rfc64PublicCatalogNativeReceiverOptionsV1['beforeAppliedHeadCommit'];

/** What a node has of asset `n` after its author shared `text`, finished at `finishedAt`. */
export async function hold(agent: DKGAgent, n: number, text: string, finishedAt: Date, sharedAt = finishedAt) {
  const quads = contentOf(n, text);
  const seal = { ...await authorSealV1(BigInt(n), '1', quads), assertionFinalizedAt: finishedAt.toISOString() } as CanonicalGraphScopedAuthorSealV1;
  await forget(agent, n);
  await agent.store.insert(quads.map(row => ({ ...row, graph: graphOf(n) })));
  return seedDurableWorkspaceAssetV1(agent, String(n), BigInt(n), 'public', { quads, seal, shareOperationId: `share-${n}-${text}`, sharedAt });
}
/** The end of a share: its content, its records in shared memory and its seal. */
export async function forget(agent: DKGAgent, n: number) {
  await agent.store.dropGraph(graphOf(n));
  await agent.store.deleteByPattern({ graph: META, subject: contextGraphAssertionUri(CONTEXT_GRAPH_ID, AUTHOR, `repair-${n}`) });
  await agent.store.deleteByPattern({ graph: SHARED_META, subject: `${ualOf(n)}#dkg-swm-head` });
}

/** The author, whose own shares never expire, and the list after each step. */
export async function author() {
  const agent = await startRepairAgentV1({
    name: 'listed-copy-author', bootstrap: bootstrapConfigV1(undefined, false),
    autoPublish: { peers: [], catalogIssuerDelegationExpiresAt: EXPIRES },
    beforeStart: (starting) => { vi.spyOn(starting, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey); },
  });
  const delivered = vi.spyOn(agent, 'deliverRfc64CatalogHeadV1');
  const list = async (): Promise<Announcement> => {
    await agent.reconcileRfc64PublicCatalogFromSwmInventoryV1({ contextGraphId: CONTEXT_GRAPH_ID, authorAddress: AUTHOR });
    return delivered.mock.calls.at(-1)![0].announcement;
  };
  return {
    agent,
    share: async (n: number, text: string, finishedAt = new Date()) => {
      const asset = await hold(agent, n, text, finishedAt);
      expect(await agent.recordRfc64SwmAuthorInventoryShadowV1({
        contextGraphId: CONTEXT_GRAPH_ID, assertionCoordinate: asset.assertionCoordinate, lifecycleAgentAddress: AUTHOR, shareOperationId: asset.shareOperationId,
      })).toMatchObject({ status: 'applied' });
      return list();
    },
    without: async (n: number) => {
      const { rows } = persistenceOf(agent).swmAuthorInventory.readSwmAuthorInventorySnapshotV1(INVENTORY, AUTHOR)!;
      expect(await agent.removeRfc64SwmAuthorInventoryRowV1({
        contextGraphId: CONTEXT_GRAPH_ID, scope: INVENTORY_SCOPE, expectedRow: rows.find(({ kaUal }) => kaUal === ualOf(n))!,
      })).toMatchObject({ status: 'applied' });
      return list();
    },
  };
}

/** `to` applies a list that is in the files of `from`. */
export function receiveList(
  from: DKGAgent, to: DKGAgent, announcement: Announcement, scope: AuthorCatalogScopeV1, deployment: CatalogSealDeploymentProfileV1,
  beforeAppliedHeadCommit?: Barrier, openPublishes?: ListsBesideOpenPublishV1,
) {
  const source = persistenceOf(from);
  const readObject = (objectDigest: Parameters<typeof source.controlObjects.getVerifiedObjectByDigest>[0]['objectDigest']) =>
    source.controlObjects.getVerifiedObjectByDigest({ objectDigest, verifyIssuerSignature: verifyControlEnvelopeIssuerSignatureV1 });
  const { controlObjects, inventory, kaBundles, listedArrivals } = persistenceOf(to);
  return new Rfc64PublicCatalogNativeReceiverV1({
    headTransport: { fetchCatalogHead: async (_peer, { catalogHeadObjectDigest }) => {
      const found = await readObject(catalogHeadObjectDigest);
      if (found === null) return null;
      assertSignedAuthorCatalogHeadEnvelopeV1(found.envelope);
      return { envelope: found.envelope, issuerSignature: found.issuerSignature };
    } },
    contentTransport: {
      fetchCatalogObject: async (_peer, request) => readObject(request.targetObjectDigest),
      fetchKaBundle: async (_peer, request) => source.kaBundles.readKaBundleByDigest(request.blobDigest),
    },
    controlObjects, inventory, kaBundles, listedArrivals, openPublishes, store: to.store, beforeAppliedHeadCommit,
    writeLocks: (to as unknown as { writeLocks: Map<string, Promise<void>> }).writeLocks,
  }).synchronizeBoundedPublicRootCatalog('in-process-author', announcement, scope, deployment);
}

/** Oxigraph, and in the Blazegraph lane a namespace there. It goes after the agents have stopped. */
async function laneStore() {
  const { store, close } = await openLaneStore();
  onTestFinished(close);
  return store;
}

/** A member. `cleanUp` runs a round in which everything older than the limit has expired. */
export async function member(from: DKGAgent, options: Partial<Parameters<typeof startRepairAgentV1>[0]> = {}) {
  const agent = await startRepairAgentV1({ name: 'listed-copy-member', bootstrap: bootstrapConfigV1(undefined, false), ...options, store: options.store ?? await laneStore() });
  // A round visits the graphs that are declared here.
  await agent.store.insert([quad('did:dkg:context-graph:ontology', `did:dkg:context-graph:${CONTEXT_GRAPH_ID}`,
    'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', 'https://dkg.network/ontology#ContextGraph')]);
  const { listedArrivals } = persistenceOf(agent);
  const lines: string[] = [];
  const log = (agent as unknown as { log: { info: unknown; warn: unknown } }).log;
  for (const level of ['info', 'warn'] as const) {
    vi.spyOn(log as Record<typeof level, (ctx: unknown, message: string) => void>, level)
      .mockImplementation((_ctx, message) => { if (message.startsWith('SWM cleanup')) lines.push(message); });
  }
  const openPublishes = new ListsBesideOpenPublishV1((contextGraphId, kaUal) => agent.isAnyPublishOpen(contextGraphId, kaUal));
  const receive = (announcement: Announcement, beforeAppliedHeadCommit?: Barrier, scope: AuthorCatalogScopeV1 = SCOPE) =>
    receiveList(from, agent, announcement, scope, NATIVE_DEPLOYMENT, beforeAppliedHeadCommit, openPublishes);
  const cleanUp = async (limitMs = 1) => {
    // The limit counts whole milliseconds.
    await new Promise(resolve => setTimeout(resolve, 5));
    lines.length = 0;
    (agent as unknown as { config: { sharedMemoryTtlMs: number } }).config.sharedMemoryTtlMs = limitMs;
    await agent.cleanupExpiredSharedMemory();
    return [...lines];
  };
  const kept = () => listedArrivals.list()[0];
  return {
    agent, store: agent.store, dataDir: join(persistenceOf(agent).rootPath, '..'), receive, cleanUp, kept,
    states: () => Object.fromEntries((kept()?.entries ?? []).map(({ kaUal, state }) => [kaUal.split('/').at(-1)!, state])),
    /** The numbers of the assets with content, and those with a seal from the list. */
    has: async () => {
      const [content, seals]: [number[], number[]] = [[], []];
      for (const n of [1, 2, 3]) {
        if (await agent.store.hasGraph(graphOf(n))) content.push(n);
        const { metaGraph, subject } = sealPlaceOf(n);
        const seal = await agent.store.query(`ASK { GRAPH <${metaGraph}> { <${subject}> ?p ?o } }`);
        if (seal.type === 'boolean' && seal.value) seals.push(n);
      }
      return { content, seals };
    },
    text: async (n: number) => {
      const result = await agent.store.query(`SELECT ?t WHERE { GRAPH <${graphOf(n)}> { ?s <https://schema.org/description> ?t } }`);
      return result.type === 'bindings' ? result.bindings.map(({ t }) => t) : [];
    },
  };
}
export type PolicyHolder = { rfc64PublicCatalogServiceV1: { acceptedPolicySnapshot(networkId: unknown, contextGraphId: unknown): unknown } };
export type Member = Awaited<ReturnType<typeof member>>;
/** The end of a process, and the next one with the same files and the same store. */
export async function stop({ agent, store }: Member) {
  vi.spyOn(store, 'close').mockResolvedValue();
  await agent.stop();
}
export const startAgain = (from: DKGAgent, { store, dataDir }: Member) => member(from, { dataDir, store });
export const both = (...assets: number[]) => ({ content: assets, seals: assets });
export const REMOVED = (n: number) => `SWM cleanup removed ${n} expired share(s) that came through a signed list`;


export const REGISTERED = { ...SCOPE, governanceChainId: '20430', governanceContractAddress: `0x${'22'.repeat(20)}` } as AuthorCatalogScopeV1;
/** Asset `n` as its author finished it at `finishedAt`. */
export async function finished(n: number, text: string, finishedAt = new Date()) {
  const quads = contentOf(n, text);
  return { n, quads, seal: { ...await authorSealV1(BigInt(n), '1', quads), assertionFinalizedAt: finishedAt.toISOString() } as CanonicalGraphScopedAuthorSealV1 };
}
/** The author's signed lists of one scope, each with exactly the assets given, stored in the files of `at`. */
export async function listsOf(at: DKGAgent, scope: AuthorCatalogScopeV1) {
  const { controlObjects, kaBundles } = persistenceOf(at);
  const signer = { issuer: AUTHOR, signDigest: (digest: Uint8Array) => AUTHOR_WALLET.signMessage(digest) };
  const start = Date.now() - 10_000;
  const time = (ms: number) => String(ms) as TimestampMsV1;
  const { authorization } = await produceDirectAuthorCatalogIssuerDelegationV1({
    scope, signer, effectiveAt: time(start - 1000), expiresAt: EXPIRES, catalogHeadIssuedAt: time(start),
  });
  const { catalogIssuerDelegation: envelope } = authorization;
  const genesis = await produceEmptyAuthorCatalogGenesisV1({ scope, catalogIssuerDelegationDigest: envelope.objectDigest as Digest32V1, issuedAt: time(start), signer });
  await controlObjects.stageVerifiedObjects([{ envelope, issuerSignature: await verifyControlEnvelopeIssuerSignatureV1(envelope) }]);
  type Input = Parameters<Rfc64PublicCatalogSuccessorProducerV1['produceAndStageExactSet']>[0];
  let before: Pick<Input, 'previousHead' | 'previousDirectoryPath' | 'previousBucket'> = {
    previousHead: genesis.head, previousDirectoryPath: genesis.directoryPath, previousBucket: null,
  };
  let step = 0;
  return async (...assets: readonly Awaited<ReturnType<typeof finished>>[]): Promise<Announcement> => {
    step += 1;
    const { publication: { head, directoryPath, bucket } } = await new Rfc64PublicCatalogSuccessorProducerV1({ controlObjects, stageKaBundle: kaBundles.putKaBundle })
      .produceAndStageExactSet({
        ...before, deployment: NATIVE_DEPLOYMENT, issuedAt: time(start + step), catalogSigner: signer, catalogIssuerAuthorization: authorization,
        assets: assets.map(({ n, quads, seal }) => ({
          assertionCoordinate: `repair-${n}` as AssertionCoordinateV1, projectionBytes: encodeCanonicalCgSharedPublicRootProjectionV1(quads), seal,
        })),
      });
    before = { previousHead: head, previousDirectoryPath: directoryPath, previousBucket: bucket };
    return {
      kind: RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_KIND_V1, networkId: NETWORK_ID, contextGraphId: scope.contextGraphId, subGraphName: null, authorAddress: AUTHOR,
      catalogEra: scope.era, catalogVersion: head.payload.version, policyDigest: `0x${'33'.repeat(32)}`, catalogHeadObjectDigest: head.objectDigest,
      signatureVariantDigest: computeControlSignatureVariantDigestHex(head.objectDigest, head.signature),
    } as Announcement;
  };
}
/** The node accepts the policy that the graph has on chain from its registration on. */
export function acceptRegistration({ agent }: Member) {
  const service = (agent as unknown as { rfc64PublicCatalogServiceV1: Rfc64PublicCatalogServiceV1 }).rfc64PublicCatalogServiceV1;
  const { policy } = service.acceptedPolicySnapshot(SCOPE.networkId, SCOPE.contextGraphId)!;
  const { governanceChainId, governanceContractAddress } = REGISTERED;
  service.acceptAuthoritativePolicySnapshot({
    policyDigest: `0x${'33'.repeat(32)}`, roster: null, policy: {
      ...policy, governanceChainId, governanceContractAddress,
      source: { kind: 'finalized-chain', chainId: governanceChainId, contractAddress: governanceContractAddress, blockNumber: '123', blockHash: `0x${'44'.repeat(32)}` },
    },
  } as Parameters<typeof service.acceptAuthoritativePolicySnapshot>[0]);
}
