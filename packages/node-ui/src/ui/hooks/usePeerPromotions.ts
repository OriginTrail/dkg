import { useFetch } from '../hooks.js';
import { bindingLexicalValue as value } from '../query-bindings.js';
import { postQueryDeduped } from '../query-api.js';
import { useAgentsStore } from '../stores/agents.js';
import type { AssertionLifecycleEvent } from './useAssertionLifecycleEvents.js';

// Scope the dataset on the daemon. Peer IDs are base58 or multibase text.
// Exclude our own operations before the limit, even for multi-agent nodes.
export function peerPromotionQuery(peer: string) {
  if (!/^[a-zA-Z0-9]+$/.test(peer)) throw new Error('Invalid local peer ID');
  return `PREFIX dkg: <http://dkg.io/ontology/>
PREFIX prov: <http://www.w3.org/ns/prov#>
SELECT ?op ?agent ?ts ?subGraph (MIN(STR(?asset)) AS ?subject) WHERE {
  GRAPH ?g {
    ?op a dkg:WorkspaceOperation ;
        dkg:publisherPeerId ?peer ;
        dkg:publishedAt ?ts ;
        prov:wasAttributedTo ?agent ;
        ?relation ?asset .
    FILTER(?relation IN (dkg:kaUal, dkg:rootEntity))
    FILTER(STR(?peer) != "${peer}")
    OPTIONAL { ?op dkg:subGraphName ?subGraph }
  }
  FILTER(STRENDS(STR(?g), "/_shared_memory_meta"))
} GROUP BY ?op ?agent ?ts ?subGraph ORDER BY DESC(?ts) ?op LIMIT 40`;
}

export async function peerPromotions(contextGraphId: string, peer: string) {
  const { result } = await postQueryDeduped({
    contextGraphId, includeContextGraphPartitions: true, includeSharedMemoryMeta: true,
    sparql: peerPromotionQuery(peer),
  });
  const events: AssertionLifecycleEvent[] = [];
  for (const row of result.bindings ?? []) {
    const eventUri = value(row.op);
    const agentUri = value(row.agent);
    const assertionUri = value(row.subject);
    const publishedAt = value(row.ts);
    if (!eventUri || !agentUri || !assertionUri || !publishedAt) continue;
    events.push({
      eventUri, agentUri, assertionUri, publishedAt, kind: 'promoted',
      assertionName: '', subGraph: value(row.subGraph),
    });
  }
  return events;
}

export function usePeerPromotions(contextGraphId: string | undefined) {
  const peer = useAgentsStore(s => s.nodeStatus?.peerId);
  return useFetch(
    () => peerPromotions(contextGraphId!, peer!), [contextGraphId, peer], 0,
    { enabled: Boolean(contextGraphId && peer), scope: JSON.stringify([contextGraphId, peer]), retention: 'scope' },
  );
}
