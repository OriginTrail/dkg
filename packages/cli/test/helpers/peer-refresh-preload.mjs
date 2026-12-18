// SPDX-License-Identifier: Apache-2.0
// Only the daemon fixture loads this producer. Observe one real HTTP read,
// then simulate the agent finishing a remote apply while the SSE stays open.
import { DKGAgent } from '@origintrail-official/dkg-agent';
import { DKGEvent } from '@origintrail-official/dkg-core';

const read = DKGAgent.prototype.readPeerPromotionPage;
DKGAgent.prototype.readPeerPromotionPage = async function (contextGraphId, ...args) {
  const events = await read.call(this, contextGraphId, ...args);
  DKGAgent.prototype.readPeerPromotionPage = read;
  const graph = 'did:dkg:context-graph:' + contextGraphId + '/_shared_memory_meta';
  const dkg = 'http://dkg.io/ontology/';
  const row = (predicate, object) => ({ graph, subject: 'urn:share:background', predicate, object });
  await this.store.insert([
    row('http://www.w3.org/1999/02/22-rdf-syntax-ns#type', dkg + 'WorkspaceOperation'),
    row('http://www.w3.org/ns/prov#wasAttributedTo', 'did:dkg:agent:remote'),
    row(dkg + 'publishedAt', '"2026-05-10T11:00:00Z"'), row(dkg + 'publisherPeerId', '"12D3remote"'),
    row(dkg + 'kaUal', 'urn:asset:background'),
  ]);
  this.eventBus.emit(DKGEvent.MEMORY_GRAPH_REFRESH, {
    contextGraphId, layers: ['swm'], operation: 'catalog_promotion', source: 'sync',
  });
  return events;
};
