// SPDX-License-Identifier: Apache-2.0

import { assertSafeIri, sparqlString } from '@origintrail-official/dkg-core';
import { canHaveAnotherDigest, workspacePublicQuadsDigestAsStored } from '@origintrail-official/dkg-publisher';
import { tryUpdateWithTouchedGraphs, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import type { GraphScopedSwmRecoveryDescriptor } from '../graph-scoped-swm-recovery.js';
import { stripMetadataLiteral } from '../metadata-literal.js';
import type { SharedMemorySnapshotMaterializer } from './swm-snapshot-materializer.js';

const DKG = 'http://dkg.io/ontology/';

/** Whether this node would take over the digest of `descriptor` for the same content: only one that names a file. */
export function takesOverDigestOf(descriptor: GraphScopedSwmRecoveryDescriptor): boolean {
  const { snapshotSource: { locator }, publicQuadsDigest } = descriptor;
  return locator.kind === 'store' && locator.ref === publicQuadsDigest;
}

/**
 * One content can have two digests. A node with another system language than most
 * wrote those of its shares in its own order up to 10.2.8. And the author of a
 * share with letters such as é, or an emoji, records the digest of the text that
 * its store gives for them, which is another one from Blazegraph; a node that
 * receives the share records that of the letters. When a peer serves the same
 * content under the other digest, the one on record here would make two contents
 * of one beside it: two digests on one operation, or two operations of which the
 * one a queued publish waits for gives way.
 *
 * So once `held`, the content of the asset's shared graph, turned out to be the
 * content of `descriptor`, the operations with that content take over its digest:
 * those the head names, and those stored beside it, such as an update that takes
 * the place of a share when that expires. All in one step, as a head that names
 * two operations with different digests cannot be read. The caller has the
 * snapshot file of that digest: a descriptor that names a file is applied only
 * after its file has arrived. An operation whose digest is not one of this
 * content is left alone. The caller holds the asset's shared-memory write lock.
 */
export async function takeOverDigestOfDescriptor(
  store: TripleStore,
  descriptor: GraphScopedSwmRecoveryDescriptor,
  held: readonly Quad[],
): Promise<void> {
  if (!canHaveAnotherDigest(held) || !takesOverDigestOf(descriptor)) return;
  const metaGraph = assertSafeIri(descriptor.metaGraph);
  // The digest is asked for in each branch: after the UNION, Oxigraph reads it for every operation of the graph.
  const digestOfOperation = `?op <${DKG}publicQuadsDigest> ?digest`;
  const found = await store.query(
    `SELECT DISTINCT ?op ?digest WHERE { GRAPH <${metaGraph}> { `
    + `{ <${assertSafeIri(descriptor.headSubject)}> <${DKG}shareOperationId> ?id . ?op <${DKG}shareOperationId> ?id . ${digestOfOperation} } `
    + `UNION { ?op <${DKG}kaUal> <${assertSafeIri(descriptor.kaUal)}> ; <${DKG}assertionVersion> ?version . ${digestOfOperation} `
    + `FILTER(STR(?version) = ${sparqlString(descriptor.assertionVersion)}) } } }`,
    { priority: 'background', source: 'agent.sharedMemorySync.earlierDigest.read' },
  );
  if (found.type !== 'bindings') return;
  const others = found.bindings.map(({ op, digest }) => ({ op: op!, digest: stripMetadataLiteral(digest!).trim() }))
    .filter(({ digest }) => digest !== descriptor.publicQuadsDigest);
  const earlier = [...new Set(others.map(({ digest }) => digest))]
    .find((digest) => workspacePublicQuadsDigestAsStored(held, descriptor.publicQuadsDigest, digest) === digest);
  if (earlier === undefined) return;
  const operations = others.filter(({ digest }) => digest === earlier).map(({ op }) => `<${assertSafeIri(op)}>`);
  // Some older operations name their snapshot file as well, by the same text.
  await tryUpdateWithTouchedGraphs(
    store,
    `DELETE { GRAPH <${metaGraph}> { ?op ?names ${sparqlString(earlier)} } } `
    + `INSERT { GRAPH <${metaGraph}> { ?op ?names ${sparqlString(descriptor.publicQuadsDigest)} } } `
    + `WHERE { VALUES ?op { ${operations.join(' ')} } `
    + `VALUES ?names { <${DKG}publicQuadsDigest> <${DKG}publicSnapshotRef> } `
    + `GRAPH <${metaGraph}> { ?op ?names ${sparqlString(earlier)} } }`,
    [metaGraph],
    { priority: 'background', source: 'agent.sharedMemorySync.earlierDigest.write', writtenGraphs: [metaGraph] },
  );
}

/** `isGraphAssetMaterialized` for a caller without the asset's write lock, which a digest that is taken over (above) needs. */
export function isGraphAssetHeld(
  materializer: Pick<SharedMemorySnapshotMaterializer, 'isGraphAssetMaterialized' | 'withKaWriteLock'>,
  contextGraphId: string,
  descriptor: GraphScopedSwmRecoveryDescriptor,
): Promise<boolean> {
  return materializer.withKaWriteLock(contextGraphId, descriptor.subGraphName, descriptor.kaUal,
    () => materializer.isGraphAssetMaterialized(descriptor));
}
