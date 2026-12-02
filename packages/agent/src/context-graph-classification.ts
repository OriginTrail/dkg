import { DKG_ONTOLOGY, assertSafeIri } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';

/** True when `contextGraphUri` is declared as a context graph of its own on this node. */
export async function isKnownContextGraphUri(
  store: TripleStore,
  contextGraphUri: string,
): Promise<boolean> {
  const metaGraph = `${contextGraphUri}/_meta`;
  const result = await store.query(
    `
      ASK {
        GRAPH <${assertSafeIri(metaGraph)}> {
          {
            <${assertSafeIri(contextGraphUri)}> <${DKG_ONTOLOGY.RDF_TYPE}> <${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}> .
          } UNION {
            <${assertSafeIri(contextGraphUri)}> <${DKG_ONTOLOGY.DKG_REGISTRATION_STATUS}> ?status .
          }
        }
      }
    `,
    { source: 'agent.subGraphClassification.knownContextGraph' },
  );
  return result.type === 'boolean' && result.value;
}
