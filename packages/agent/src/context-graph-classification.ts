import { DKG_ONTOLOGY, assertSafeIri } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';

/**
 * True when the graph's own `_meta` says that it is private: its access policy does, or it names no
 * policy and lists members. What a shared catalogue says about it does not count.
 */
export async function isPrivateInOwnMeta(store: TripleStore, contextGraphUri: string): Promise<boolean> {
  const uri = `<${assertSafeIri(contextGraphUri)}>`;
  const policy = (name: string, value: string) => `${uri} <${DKG_ONTOLOGY.DKG_ACCESS_POLICY}> ?${name} . FILTER(LCASE(STR(?${name})) = "${value}")`;
  const result = await store.query(`ASK { GRAPH <${assertSafeIri(`${contextGraphUri}/_meta`)}> {
    { ${policy('policy', 'private')} } UNION {
      VALUES ?gate { <${DKG_ONTOLOGY.DKG_ALLOWED_AGENT}> <${DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT}> <${DKG_ONTOLOGY.DKG_ALLOWED_PEER}> }
      ${uri} ?gate ?member .
      FILTER NOT EXISTS { ${policy('open', 'public')} }
    }
  } }`, { source: 'agent.contextGraphClassification.privateInOwnMeta' });
  return result.type === 'boolean' && result.value;
}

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
