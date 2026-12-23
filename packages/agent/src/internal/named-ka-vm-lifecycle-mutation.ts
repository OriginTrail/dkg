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
import { VM_CURRENT_ASSERTION_PRED, WM_CURRENT_ASSERTION_PRED, SWM_CURRENT_ASSERTION_PRED } from '@origintrail-official/dkg-publisher';

const MEMORY_LAYER_PRED = 'http://dkg.io/ontology/memoryLayer';
const STATE_PRED = 'http://dkg.io/ontology/state';
const PUBLISHED_UAL_PRED = 'http://dkg.io/ontology/publishedUal';
const ASSERTION_GRAPH_PRED = 'http://dkg.io/ontology/assertionGraph';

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
  /** Another WM draft or SWM share now owns the mutable lifecycle fields. */
  readonly preserveDraft?: boolean;
  /** The locked retirement proved both mutable pointers belong to the older seal. */
  readonly retireOvertakenShare?: boolean;
  /** Confirmed exact current share only, under the lifecycle and VM locks. */
  readonly consumeSwmPointer?: boolean;
  readonly inheritedRoots?: { wm?: string; swm?: string };
}

import type { StoreMutation } from './store-mutation.js';

/** One validated source of truth for query scope and observer scope; no caller-supplied hints. */
export function buildNamedKaVmLifecycleMutation(input: PublishedNamedKaVmLifecycleInput): {
  readonly replacements: readonly Quad[];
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
  const replacements: Quad[] = [];
  // Absent mutable pointers inherit VM. Persist the old effective values
  // before advancing VM, including in the ordered non-SPARQL fallback.
  if (input.preserveDraft && input.inheritedRoots) {
    for (const [predicate, root] of [[WM_CURRENT_ASSERTION_PRED, input.inheritedRoots.wm],
      [SWM_CURRENT_ASSERTION_PRED, input.inheritedRoots.swm]] as const) {
      if (root === undefined || root === bareMerkleRoot) continue;
      if (!/^[0-9a-f]{64}$/.test(root)) throw new Error('Invalid inherited assertion root');
      replacements.push(replacement(lifecycleUri, predicate, sparqlString(root)));
    }
  }
  if (input.retireOvertakenShare) {
    if (input.preserveDraft || input.preserveVerifiedVmProof) throw new Error('Conflicting named share retirement');
  }
  if (!input.preserveVerifiedVmProof) {
    replacements.push(replacement(lifecycleUri, VM_CURRENT_ASSERTION_PRED, sparqlString(bareMerkleRoot)));
  }
  if (!input.preserveDraft) {
    if (!input.preserveVerifiedVmProof) {
      replacements.push(replacement(lifecycleUri, MEMORY_LAYER_PRED, sparqlString(MemoryLayer.VerifiableMemory)));
    }
    replacements.push(
      replacement(assertionUri, MEMORY_LAYER_PRED, sparqlString(MemoryLayer.VerifiableMemory)),
      replacement(lifecycleUri, STATE_PRED, sparqlString('published')),
    );
  }
  if (input.publishedUal !== undefined) {
    replacements.push(replacement(lifecycleUri, PUBLISHED_UAL_PRED, sparqlString(input.publishedUal)));
  }

  // Without a packed ID, preserve both existing graph pointers exactly as before.
  if (!input.preserveDraft && input.packedKaId !== undefined) {
    const vmAuthor = `0x${(input.packedKaId >> 96n).toString(16).padStart(40, '0')}`;
    const vmNumber = input.packedKaId & ((1n << 96n) - 1n);
    const layerGraph = (layer: MemoryLayer) => contextGraphLayerUri(
      input.contextGraphId, layer, vmAuthor, vmNumber, input.subGraphName,
    );
    replacements.push(
      replacement(lifecycleUri, ASSERTION_GRAPH_PRED, layerGraph(MemoryLayer.VerifiableMemory)),
      replacement(layerGraph(MemoryLayer.WorkingMemory), MEMORY_LAYER_PRED, sparqlString(MemoryLayer.VerifiableMemory)),
    );
  }

  const appendOnly: Quad[] = [];
  const deletions: { graph: string; subject: string; predicate: string }[] = [];
  if (input.priorAssertion !== undefined) {
    const prior = input.priorAssertion.toLowerCase().replace(/^0x/, '');
    if (!/^[0-9a-f]{64}$/.test(prior)) throw new Error('Invalid prior assertion for named KA VM lifecycle');
    const priorUri = `${lifecycleUri}#assertion-${prior}`;
    appendOnly.push(replacement(lifecycleUri, 'http://www.w3.org/ns/prov#wasRevisionOf', priorUri),
      replacement(priorUri, VM_CURRENT_ASSERTION_PRED, sparqlString(prior)));
  }
  // Missing pointers inherit VM. Retire them only after the exact seal and
  // both mutable layers have been checked under the writer locks.
  if (input.retireOvertakenShare || (input.priorAssertion !== undefined && !input.preserveDraft)) {
    deletions.push({ graph: metaGraph, subject: lifecycleUri, predicate: WM_CURRENT_ASSERTION_PRED });
  }
  if (input.retireOvertakenShare || (input.consumeSwmPointer && !input.preserveDraft && !input.preserveVerifiedVmProof)) {
    deletions.push({ graph: metaGraph, subject: lifecycleUri, predicate: SWM_CURRENT_ASSERTION_PRED });
  }
  const renderTriple = ({ subject, predicate, object }: Quad) =>
    `${formatSparqlTerm(subject, { position: 'subject' })} ${formatSparqlTerm(predicate, { position: 'predicate' })} ${formatSparqlTerm(object, { position: 'object' })} .`;
  const deletion = deletions.map(({ subject, predicate }, index) =>
    `${formatSparqlTerm(subject, { position: 'subject' })} ${formatSparqlTerm(predicate, { position: 'predicate' })} ?removed${index} .`);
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
    replacements, appendOnly, deletions,
    graph: metaGraph,
    sparql: `
      DELETE { GRAPH ${graph} { ?subject ?predicate ?previous . ${deletion.join(' ')} } }
      INSERT { GRAPH ${graph} { ?subject ?predicate ?replacement . ${additions} } }
      WHERE {
        VALUES (?subject ?predicate ?replacement) { ${values} }
        OPTIONAL { GRAPH ${graph} { ?subject ?predicate ?previous } }
        ${deletion.map(term => `OPTIONAL { GRAPH ${graph} { ${term} } }`).join(' ')}
      }
    `,
    mutation: {
      removals: [...replacements.map(({ subject, predicate }) => ({ graph: metaGraph, subject, predicate })), ...deletions],
      quads: [...replacements, ...appendOnly],
    },
  };
}
