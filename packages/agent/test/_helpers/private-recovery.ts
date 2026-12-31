// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import {
  MemoryLayer, contextGraphMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  computeFlatKCRootV10, storeKnowledgeAssetOperationPublicQuads, storeKnowledgeAssetWorkspaceHead, workspacePublicQuadsDigest,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { createSwmRecoveryMutationRuntimeV1 } from '../../src/sync/requester/swm-recovery-apply.js';
import { SwmTargetExecutorSessionFactoryV1 } from '../../src/sync/requester/swm-target-executor.js';
import { MemoryWorkspaceSnapshotStore } from './memory-workspace-snapshot-store.js';

/** The context graph that these fixtures share and recover. */
export const CG = 'recovery-rounds';
export const DKG = 'http://dkg.io/ontology/';
const INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';
const AUTHOR = `0x${'11'.repeat(20)}`;

export type RecoveryShare = Awaited<ReturnType<typeof shareOf>>;

/** One share of an asset, as the node that holds it stores it, and the rows of its publication. */
export async function shareOf(n: number, name: string, sub?: string, at = '2026-12-27T00:00:00Z') {
  const ual = `did:dkg:evm:31337/${AUTHOR}/${n}`;
  const scope = createGraphKnowledgeAssetScope(ual, 1);
  const [swm, vm] = [MemoryLayer.SharedWorkingMemory, MemoryLayer.VerifiableMemory].map(layer => knowledgeAssetLayerGraphUri(CG, layer, scope, sub));
  const quads = [{ subject: `urn:thing:${n}`, predicate: 'http://schema.org/name', object: `"${name} ${n}"`, graph: '' }];
  const store = new OxigraphStore();
  const common = { store, graphManager: new GraphManager(store), contextGraphId: CG, shareOperationId: `${name}-${n}`, kaUal: ual, assertionVersion: '1', subGraphName: sub };
  await storeKnowledgeAssetOperationPublicQuads({
    ...common, quads: quads.map(quad => ({ ...quad, graph: swm! })), privateTripleCount: 0, publisherPeerId: 'peer-source', accessPolicy: 'public',
    allowedPeers: [], agentAddress: AUTHOR, timestamp: new Date(at), publicSnapshotStore: new MemoryWorkspaceSnapshotStore(),
  } as Parameters<typeof storeKnowledgeAssetOperationPublicQuads>[0]);
  await storeKnowledgeAssetWorkspaceHead(common as Parameters<typeof storeKnowledgeAssetWorkspaceHead>[0]);
  const metaGraph = `did:dkg:context-graph:${CG}${sub ? `/${sub}` : ''}/_shared_memory_meta`;
  const read = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${metaGraph}> { ?s ?p ?o } }`);
  await store.close();
  const meta: Quad[] = read.type === 'bindings' ? read.bindings.map(row => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph: metaGraph })) : [];
  const row = (predicate: string, object: string) => ({ subject: ual, predicate: `${DKG}${predicate}`, object, graph: contextGraphMetaUri(CG) });
  const published = [
    ...quads.map(quad => ({ ...quad, graph: vm! })), row('status', '"confirmed"'), row('assertionVersion', `"1"^^<${INTEGER}>`),
    row('merkleRoot', `"${ethers.hexlify(computeFlatKCRootV10(quads, []))}"`),
  ];
  return { ual, swm: swm!, quads, digest: workspacePublicQuadsDigest(quads), metaGraph, meta, published, stored: [...quads.map(quad => ({ ...quad, graph: swm! })), ...meta] };
}

/** What the store holds of an asset in shared memory: the objects of its content, then the operations that its head names. */
export async function shownShare(store: OxigraphStore, { swm, metaGraph, ual }: RecoveryShare): Promise<string[]> {
  const read = async (query: string) => {
    const rows = await store.query(query);
    return rows.type === 'bindings' ? rows.bindings.map(row => row['o']!.replace(/^"|"$/g, '')) : [];
  };
  return [...await read(`SELECT ?o WHERE { GRAPH <${swm}> { ?s ?p ?o } }`), ...await read(`SELECT ?o WHERE { GRAPH <${metaGraph}> { <${ual}#dkg-swm-head> <${DKG}shareOperationId> ?o } }`)];
}

type Ports = ConstructorParameters<typeof SwmTargetExecutorSessionFactoryV1>[0];

/** A member's session with a peer that serves these shares and their snapshots. */
export function recoverySession(store: OxigraphStore, served: readonly RecoveryShare[], sub: string | undefined, ports: Partial<Ports> = {}) {
  const none = () => undefined;
  const invalidateListContextGraphsCache = none;
  const snapshots = new MemoryWorkspaceSnapshotStore();
  for (const { digest, quads } of served) snapshots.snapshots.set(digest, quads);
  return new SwmTargetExecutorSessionFactoryV1({
    store, writeLocks: new Map(), listSubGraphs: async () => (sub ? [{ name: sub }] : []), createContextGraphSyncDeadline: () => Number.MAX_SAFE_INTEGER,
    fetchSyncPages: async (_ctx, _peer, _cg, _swm, phase) => {
      const quads = phase === 'meta' ? served.flatMap(({ meta }) => meta) : [];
      return { quads, bytesReceived: 0, timedOut: false, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: phase, completed: true };
    },
    processSharedMemoryBatch: async (data, meta) => ({
      verifiedData: data, verifiedMeta: meta, totalFetchedDataQuads: data.length, totalFetchedMetaQuads: meta.length, droppedDataTriples: 0, emptyResponses: 0, entityCreators: [],
    }),
    publicSnapshotStore: snapshots,
    // A graph with the author's lists has the root lane's boundary; here no asset has a row for it.
    resolveRootSnapshotAtomicCompanion: () => undefined,
    recoveryMutation: createSwmRecoveryMutationRuntimeV1({ store, recordDrops: none, invalidateListContextGraphsCache }),
    recordDrops: none, invalidateListContextGraphsCache, setCheckpoint: none, deleteCheckpoint: none, deletePublicCheckpoint: none,
    ensureOwnedMap: () => new Map(), retireFinalizedSwmTwin: async () => undefined, logInfo: none, logWarn: none, logDebug: none,
    ...ports,
  }).createSession();
}
