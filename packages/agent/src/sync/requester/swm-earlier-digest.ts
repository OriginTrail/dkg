// SPDX-License-Identifier: Apache-2.0

import { assertSafeIri, formatSparqlTerm } from '@origintrail-official/dkg-core';
import { systemHasItsOwnOrder, workspacePublicQuadsDigestAsStored } from '@origintrail-official/dkg-publisher';
import { tryUpdateWithTouchedGraphs, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import type { GraphScopedSwmRecoveryDescriptor } from '../graph-scoped-swm-recovery.js';
import { stripMetadataLiteral } from '../metadata-literal.js';

const DKG = 'http://dkg.io/ontology/';

/**
 * A node with another system language than most wrote the digests of its shares
 * in its own order up to 10.2.8. When a peer serves the same content, its record
 * carries the digest that every node writes now. Beside it the earlier digest
 * would make two contents of one: two digests on one operation, or two
 * operations of which the one a queued publish waits for gives way.
 *
 * So once `held`, the content of the asset's shared graph, turned out to be the
 * content of `descriptor`, the operations the head names take over its digest.
 * The caller has the snapshot file of that digest: a descriptor that names a
 * file is applied only after its file has arrived. An operation whose digest is
 * not one of this content is left alone.
 */
export async function takeOverDigestOfDescriptor(
  store: TripleStore,
  descriptor: GraphScopedSwmRecoveryDescriptor,
  held: readonly Quad[],
): Promise<void> {
  const { locator } = descriptor.snapshotSource;
  if (!systemHasItsOwnOrder() || locator.kind !== 'store' || locator.ref !== descriptor.publicQuadsDigest) return;
  const metaGraph = assertSafeIri(descriptor.metaGraph);
  const found = await store.query(
    `SELECT DISTINCT ?op ?digest WHERE { GRAPH <${metaGraph}> { `
    + `<${assertSafeIri(descriptor.headSubject)}> <${DKG}shareOperationId> ?id . `
    + `?op <${DKG}shareOperationId> ?id ; <${DKG}publicQuadsDigest> ?digest } }`,
    { priority: 'background', source: 'agent.sharedMemorySync.earlierDigest.read' },
  );
  if (found.type !== 'bindings') return;
  for (const { op, digest } of found.bindings) {
    const stored = digest && stripMetadataLiteral(digest).trim();
    if (!op || !stored || stored === descriptor.publicQuadsDigest
      || workspacePublicQuadsDigestAsStored(held, descriptor.publicQuadsDigest, stored) !== stored) continue;
    // Some older operations name their snapshot file as well, by the same text.
    const earlier = formatSparqlTerm(digest, { position: 'object' });
    const row = `<${assertSafeIri(op)}> ?names`;
    await tryUpdateWithTouchedGraphs(
      store,
      `DELETE { GRAPH <${metaGraph}> { ${row} ${earlier} } } `
      + `INSERT { GRAPH <${metaGraph}> { ${row} "${descriptor.publicQuadsDigest}" } } `
      + `WHERE { VALUES ?names { <${DKG}publicQuadsDigest> <${DKG}publicSnapshotRef> } `
      + `GRAPH <${metaGraph}> { ${row} ${earlier} } }`,
      [metaGraph],
      { priority: 'background', source: 'agent.sharedMemorySync.earlierDigest.write', writtenGraphs: [metaGraph] },
    );
  }
}
