// Scope the dataset on the daemon. Peer IDs are base58 or multibase text.
// Exclude our own operations before the limit, even for multi-agent nodes.
export function peerPromotionQuery(peer: string) {
  if (!/^[a-zA-Z0-9]+$/.test(peer) || peer.toLowerCase() === 'unknown') throw new Error('Invalid local peer ID');
  return `PREFIX dkg: <http://dkg.io/ontology/>
PREFIX prov: <http://www.w3.org/ns/prov#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT ?op (MIN(?date) AS ?ts) (MIN(?author) AS ?agent)
    (MIN(?name) AS ?subGraph) (MIN(STR(?asset)) AS ?subject) WHERE {
  GRAPH ?g {
    {
      ?op a dkg:WorkspaceOperation ; dkg:publisherPeerId ?peer .
      FILTER(STR(?peer) != "${peer}" && LCASE(STR(?peer)) != "unknown" && REGEX(STR(?peer), "^[a-zA-Z0-9]+$"))
      FILTER NOT EXISTS {
        ?op dkg:shareOperationId ?id .
        FILTER(STRSTARTS(STR(?id), "storage-ack-"))
      }
      FILTER(!REGEX(STR(?op), ":storage-ack-[^:]+$"))
    } UNION {
      ?op a dkg:CatalogPromotion .
      FILTER(STRSTARTS(STR(?op), "urn:dkg:catalog-promotion:"))
    }
    ?op dkg:publishedAt ?rawDate ; prov:wasAttributedTo ?author ; ?relation ?asset .
    FILTER(?relation IN (dkg:kaUal, dkg:rootEntity))
    BIND(xsd:dateTime(STR(?rawDate)) AS ?date)
    FILTER(BOUND(?date))
    OPTIONAL { ?op dkg:subGraphName ?name }
  }
  FILTER(STRENDS(STR(?g), "/_shared_memory_meta"))
} GROUP BY ?op ORDER BY DESC(?ts) ?op LIMIT 40`;
}

export function peerPromotionRequest(contextGraphId: string, peer: string) {
  return {
    contextGraphId, literalContextGraphId: true, includeContextGraphPartitions: true,
    includeSharedMemoryMeta: true, sparql: peerPromotionQuery(peer),
  };
}
