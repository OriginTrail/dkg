// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri } from '@origintrail-official/dkg-core';
import { deleteByPatternWithoutCount, type GraphManager, type TripleStore } from '@origintrail-official/dkg-storage';
import { readCurrentAssertionVersion } from './materialization-assertion-version.js';
import { withMaterializationLock } from './metadata.js';
import type { PendingPublish } from './pending-publish.js';

type ConfirmationLookup = (ual: string, contextGraphId: string) => Promise<boolean>;

export async function cleanupRestoredPublish(
  store: TripleStore, graphManager: GraphManager, confirmed: ConfirmationLookup, pending: PendingPublish,
): Promise<void> {
  const { ual, graphScoped, contextGraphId } = pending;
  const meta = graphManager.metaGraphUri(contextGraphId);
  if (graphScoped) {
    await withMaterializationLock(meta, ual, async () => {
      if (await confirmed(ual, contextGraphId)) return;
      const current = await readCurrentAssertionVersion(store, meta, ual);
      if (current !== undefined && current !== BigInt(graphScoped.assertionVersion)) return;
      await store.dropGraph(graphScoped.vmGraph);
      await store.dropGraph(graphScoped.swmGraph);
      await deleteByPatternWithoutCount(store, { graph: meta, subject: ual });
    });
  } else {
    await expireRestoredLegacy(store, graphManager, confirmed, pending, meta);
  }
}

async function expireRestoredLegacy(store: TripleStore, graphManager: GraphManager, confirmed: ConfirmationLookup, { ual, contextGraphId, rootEntities }: PendingPublish, meta: string): Promise<void> {
  if (await confirmed(ual, contextGraphId)) return;
  const graph = graphManager.dataGraphUri(contextGraphId);
  // Admission shares the registry's per-context root locks. A newer owner
  // may already be confirmed (and gone from memory) when a retry starts.
  let sharedRoot = false;
  for (const root of rootEntities) {
    const owners = await store.query(`SELECT ?owner WHERE { GRAPH <${assertSafeIri(meta)}> {
      ?owner <http://dkg.io/ontology/rootEntity> <${assertSafeIri(root)}> .
      FILTER(?owner != <${assertSafeIri(ual)}> && !STRSTARTS(STR(?owner), CONCAT(STR(<${assertSafeIri(ual)}>), "/")))
    } } LIMIT 1`);
    if (owners.type !== 'bindings') throw new Error('Missing root ownership result');
    if (owners.bindings.length) {
      // A legacy journal records roots, not per-triple ownership. Keep
      // the durable cleanup marker until removal can be proven safe.
      sharedRoot = true;
      continue;
    }
    await deleteByPatternWithoutCount(store, { graph, subject: root });
    await store.deleteBySubjectPrefix(graph, root + '/.well-known/genid/');
  }
  if (sharedRoot) throw new Error('Legacy publish cleanup deferred because another publication references the root');
  await store.deleteBySubjectPrefix(meta, ual + '/');
  await deleteByPatternWithoutCount(store, { graph: meta, subject: ual });
}
