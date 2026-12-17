// SPDX-License-Identifier: Apache-2.0
import {
  DKGEvent, contextGraphSharedMemoryMetaUri, toAgentDid, type VerifiedCatalogSealBindingSnapshotV1,
} from '@origintrail-official/dkg-core';
import type { DKGAgent } from '../dkg-agent.js';

const DKG = 'http://dkg.io/ontology/';

/** Display-only history, separate from workspace operations and their recovery
 * protocol. A relayed head carries the same verified author seal and time. */
export async function recordCatalogPromotions(
  agent: Pick<DKGAgent, 'store' | 'eventBus'> & {
    listLocalAgents(): readonly { agentAddress: string }[];
  },
  seals: readonly VerifiedCatalogSealBindingSnapshotV1[],
): Promise<void> {
  const local = new Set(agent.listLocalAgents().map(a => a.agentAddress.toLowerCase()));
  const remote = seals.filter(s => s.subGraphName === null && !local.has(s.authorAddress.toLowerCase()));
  if (!remote.length) return;
  const { contextGraphId } = remote[0]!;
  const graph = contextGraphSharedMemoryMetaUri(contextGraphId);
  const activity = remote.flatMap(({ seal, sealDigest, authorAddress }) => {
    // A successor head can carry unchanged rows. The seal, not the head
    // or forwarding peer, identifies this one promotion across replays.
    const subject = 'urn:dkg:catalog-promotion:' + sealDigest;
    return [
      ['http://www.w3.org/1999/02/22-rdf-syntax-ns#type', DKG + 'CatalogPromotion'],
      ['http://www.w3.org/ns/prov#wasAttributedTo', toAgentDid(authorAddress)],
      [DKG + 'publishedAt', JSON.stringify(seal.assertionFinalizedAt) + '^^<http://www.w3.org/2001/XMLSchema#dateTime>'],
      [DKG + 'kaUal', seal.kaUal],
    ].map(([predicate, object]) => ({ subject, graph, predicate: predicate!, object: object! }));
  });
  await agent.store.insert(activity);
  agent.eventBus.emit(DKGEvent.MEMORY_GRAPH_CHANGED, {
    contextGraphId, layers: ['swm'], operation: 'catalog_promotion', source: 'sync',
  });
}
