// SPDX-License-Identifier: Apache-2.0

import {
  MemoryLayer,
  formatSparqlTerm,
  sparqlString,
  assertionLifecycleUri,
  contextGraphAssertionUri,
  contextGraphLayerUri,
  contextGraphMetaUri,
} from '@origintrail-official/dkg-core';
import {
  type Quad,
} from '@origintrail-official/dkg-storage';
import { PROV_WAS_REVISION_OF, VM_CURRENT_ASSERTION_PRED, WM_CURRENT_ASSERTION_PRED } from '@origintrail-official/dkg-publisher';

const MEMORY_LAYER_PRED = 'http://dkg.io/ontology/memoryLayer';
const STATE_PRED = 'http://dkg.io/ontology/state';
const PUBLISHED_UAL_PRED = 'http://dkg.io/ontology/publishedUal';
const ASSERTION_GRAPH_PRED = 'http://dkg.io/ontology/assertionGraph';

/** An earlier version of an asset, which its record names with `PROV_WAS_REVISION_OF`. `root`: lowercase hex digits without 0x. */
export const assertionRevisionUri = (lifecycleUri: string, root: string): string => `${lifecycleUri}#assertion-${root}`;

export interface PublishedNamedKaVmLifecycleInput {
  readonly contextGraphId: string;
  readonly agentAddress: string;
  readonly name: string;
  readonly subGraphName?: string;
  readonly publishedUal?: string;
  /** The chain-current root to materialize, which may supersede the queued root. */
  readonly merkleRoot: string;
  readonly packedKaId?: bigint;
  /** An update appends lineage and converges WM in the same lifecycle mutation. */
  readonly priorAssertion?: string;
  /** Incomplete-descriptor repair has already proved these fields; never replace its retry evidence. */
  readonly preserveVerifiedVmProof?: boolean;
  /** The asset has newer content by now, a draft or a share: note what is published, and leave its state as it is. */
  readonly besideNewerContent?: boolean;
}

import type { StoreMutation } from './store-mutation.js';

/** One validated source of truth for query scope and observer scope; no caller-supplied hints. */
export function buildNamedKaVmLifecycleMutation(input: PublishedNamedKaVmLifecycleInput): {
  /**
   * All replacements, apart by what a retry goes by when a store takes the rows one by one: `version` and then `state`
   * are the last two. Each is absent when the record keeps what it has.
   */
  readonly replacements: { readonly first: readonly Quad[]; readonly version?: Quad; readonly state?: Quad };
  readonly appendOnly: readonly Quad[];
  readonly deletions: readonly { graph: string; subject: string; predicate: string }[];
  readonly graph: string;
  readonly sparql: string;
  readonly mutation: StoreMutation;
} {
  const assertionUri = contextGraphAssertionUri(
    input.contextGraphId,
    input.agentAddress,
    input.name,
    input.subGraphName,
  );
  const lifecycleUri = assertionLifecycleUri(
    input.contextGraphId,
    input.agentAddress,
    input.name,
    input.subGraphName,
  );
  const metaGraph = contextGraphMetaUri(input.contextGraphId);
  const bareMerkleRoot = input.merkleRoot.toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(bareMerkleRoot)) {
    throw new Error(
      `Cannot stamp named KA VM lifecycle for "${input.name}": invalid merkle root ${input.merkleRoot}`,
    );
  }

  const replacement = (subject: string, predicate: string, object: string): Quad => ({
    subject, predicate, object, graph: metaGraph,
  });
  const version = input.preserveVerifiedVmProof
    ? undefined : replacement(lifecycleUri, VM_CURRENT_ASSERTION_PRED, sparqlString(bareMerkleRoot));
  const state = input.besideNewerContent ? undefined : replacement(lifecycleUri, STATE_PRED, sparqlString('published'));
  const first = [
    ...(input.preserveVerifiedVmProof || input.besideNewerContent
      ? [] : [replacement(lifecycleUri, MEMORY_LAYER_PRED, sparqlString(MemoryLayer.VerifiableMemory))]),
    ...(input.besideNewerContent ? [] : [replacement(assertionUri, MEMORY_LAYER_PRED, sparqlString(MemoryLayer.VerifiableMemory))]),
    ...(input.publishedUal !== undefined
      ? [replacement(lifecycleUri, PUBLISHED_UAL_PRED, sparqlString(input.publishedUal))] : []),
  ];

  // Without a packed ID, preserve both existing graph pointers exactly as before.
  if (input.packedKaId !== undefined && !input.besideNewerContent) {
    const vmAuthor = `0x${(input.packedKaId >> 96n).toString(16).padStart(40, '0')}`;
    const vmNumber = input.packedKaId & ((1n << 96n) - 1n);
    const layerGraph = (layer: MemoryLayer) => contextGraphLayerUri(
      input.contextGraphId, layer, vmAuthor, vmNumber, input.subGraphName,
    );
    first.push(
      replacement(lifecycleUri, ASSERTION_GRAPH_PRED, layerGraph(MemoryLayer.VerifiableMemory)),
      replacement(layerGraph(MemoryLayer.WorkingMemory), MEMORY_LAYER_PRED, sparqlString(MemoryLayer.VerifiableMemory)),
    );
  }

  const replacements = [...first, ...(version ? [version] : []), ...(state ? [state] : [])];

  const appendOnly: Quad[] = [];
  const deletions: { graph: string; subject: string; predicate: string }[] = [];
  if (input.priorAssertion !== undefined) {
    const prior = input.priorAssertion.toLowerCase().replace(/^0x/, '');
    if (!/^[0-9a-f]{64}$/.test(prior)) throw new Error('Invalid prior assertion for named KA VM lifecycle');
    const priorUri = assertionRevisionUri(lifecycleUri, prior);
    appendOnly.push(replacement(lifecycleUri, PROV_WAS_REVISION_OF, priorUri),
      replacement(priorUri, VM_CURRENT_ASSERTION_PRED, sparqlString(prior)));
    if (!input.besideNewerContent) deletions.push({ graph: metaGraph, subject: lifecycleUri, predicate: WM_CURRENT_ASSERTION_PRED });
  }
  const renderTriple = ({ subject, predicate, object }: Quad) =>
    `${formatSparqlTerm(subject, { position: 'subject' })} ${formatSparqlTerm(predicate, { position: 'predicate' })} ${formatSparqlTerm(object, { position: 'object' })} .`;
  const deletion = deletions.map(({ subject, predicate }) =>
    `${formatSparqlTerm(subject, { position: 'subject' })} ${formatSparqlTerm(predicate, { position: 'predicate' })} ?priorWm .`).join('\n');
  const additions = appendOnly.map(renderTriple).join('\n');

  // Validate every term before any mutation, including optional graph pointers.
  // Keep RDF Quad fields separate from rendered SPARQL so fallback uses the same terms.
  const graph = formatSparqlTerm(metaGraph, { position: 'graph' });
  const values = replacements.map(({ subject, predicate, object }) => `(
    ${formatSparqlTerm(subject, { position: 'subject' })}
    ${formatSparqlTerm(predicate, { position: 'predicate' })}
    ${formatSparqlTerm(object, { position: 'object' })}
  )`).join('\n');
  return {
    replacements: { first, version, state }, appendOnly, deletions,
    graph: metaGraph,
    sparql: `
      DELETE { GRAPH ${graph} { ?subject ?predicate ?previous . ${deletion} } }
      INSERT { GRAPH ${graph} { ?subject ?predicate ?replacement . ${additions} } }
      WHERE {
        VALUES (?subject ?predicate ?replacement) { ${values} }
        OPTIONAL { GRAPH ${graph} { ?subject ?predicate ?previous } }
        ${deletion ? `OPTIONAL { GRAPH ${graph} { ${deletion} } }` : ''}
      }
    `,
    mutation: {
      removals: [...replacements.map(({ subject, predicate }) => ({ graph: metaGraph, subject, predicate })), ...deletions],
      quads: [...replacements, ...appendOnly],
    },
  };
}
