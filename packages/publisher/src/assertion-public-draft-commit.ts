// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { ASSERTION_SEAL_PREDICATES, assertSafeIri, assertQuadLiteralsMutf8Safe, formatSparqlTerm } from '@origintrail-official/dkg-core';
import { canonicalizeRdfObjectTerm } from '@origintrail-official/dkg-rdf-utils';
import {
  ATOMIC_ASSET_GROUP_MAX_UPDATE_BYTES, supportsAtomicSparqlModify, tryUpdateWithTouchedGraphs,
  type Quad, type TripleStore,
} from '@origintrail-official/dkg-storage';
import type { AssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import { assertionScopedHasQuads, readAssertionScopedQuads } from './assertion-scoped-graphs.js';
import type { ResolvedAssertionSource } from './assertion-seal-recovery.js';
import { SWM_CURRENT_ASSERTION_PRED } from './metadata.js';

const DKG = 'http://dkg.io/ontology/';
const RECEIPT = DKG + 'publicDraftDigest';

export function draftDigest(rows: Quad[]) {
  const terms = rows.map(q => JSON.stringify([q.subject, q.predicate, canonicalizeRdfObjectTerm(q.object)]));
  return ethers.id(JSON.stringify([...new Set(terms)].sort()));
}

interface SealTransition {
  source?: { loaded: ResolvedAssertionSource['loadedSeal']; shared: boolean };
  activeSubjects: string[];
  recoveryGraph: string;
  recoverySubject: string;
}

function iri(value: string) {
  return `<${assertSafeIri(value)}>`;
}
function triples(rows: Quad[]) {
  assertQuadLiteralsMutf8Safe(rows, { label: 'public draft' });
  return rows.map(q => [formatSparqlTerm(q.subject, { position: 'subject' }),
    formatSparqlTerm(q.predicate, { position: 'predicate' }), formatSparqlTerm(q.object, { position: 'object' }), '.'].join(' ')).join('\n');
}

/** One DELETE/INSERT transaction, including generated event identities and the
 * seal transition. Keep the confirmed VM archive separate from SWM retries.
 * No other writer's metadata or unrelated predicates are deleted. */
export async function commitPublicDraft(
  store: TripleStore,
  draft: { graphUri: string; metaGraph: string; lifecycleSubject: string; preserved: Quad[]; lifecycleQuads: Quad[] },
  record: AssertionLifecycleRecord, next: Quad[], transition: SealTransition, written: Quad[],
): Promise<void> {
  if (!supportsAtomicSparqlModify(store)) throw new Error('Store does not support atomic public draft replacement');
  const { graphUri: graph, metaGraph: meta, lifecycleSubject: subject, preserved, lifecycleQuads } = draft;
  if (await assertionScopedHasQuads(store, graph, 'named-only')) throw new Error('Cannot replace a draft with named graphs');
  const digest = JSON.stringify(draftDigest(next));
  if (record.bindings.some(row => row.p === RECEIPT && row.o === digest)
      && record.bindings.some(row => row.p === DKG + 'state' && row.o === '"created"')
      && JSON.stringify(draftDigest(await readAssertionScopedQuads(store, graph))) === digest) return;

  const { source, activeSubjects, recoveryGraph } = transition;
  const metadata = [...lifecycleQuads, ...written, { subject, graph: meta, predicate: RECEIPT, object: digest },
    { subject: graph, predicate: DKG + 'memoryLayer', object: '"WM"', graph: meta },
    ...preserved.filter(q => !lifecycleQuads.some(row => row.subject === subject && row.predicate === q.predicate))];
  const sealPredicates = new Set<string>(Object.values(ASSERTION_SEAL_PREDICATES));
  const predicateValues = [...sealPredicates].map(iri).join(' ');
  const erase = [
    `GRAPH ${iri(graph)} { ?s ?p ?o }`,
    `GRAPH ${iri(meta)} { ${iri(subject)} ?lp ?lo }`,
    `GRAPH ${iri(meta)} { ?active ?ap ?ao }`,
  ];
  const where = [erase[0], erase[1],
    `VALUES ?active { ${activeSubjects.map(iri).join(' ')} } VALUES ?ap { ${predicateValues} } ${erase[2]}`];
  const graphs = [graph, meta];
  const insert = [`GRAPH ${iri(graph)} { ${triples(next)} }`];
  if (source) {
    const archive = transition.recoverySubject + (source.shared ? '/swm' : '');
    if (source.shared && !metadata.some(q => q.predicate === SWM_CURRENT_ASSERTION_PRED)) {
      metadata.push({ subject, predicate: SWM_CURRENT_ASSERTION_PRED, graph: meta,
        object: JSON.stringify(ethers.hexlify(source.loaded.seal.merkleRoot).slice(2)) });
    }
    if (source.loaded.subject !== archive) {
      const seal = source.loaded.quads.filter(q => sealPredicates.has(q.predicate))
        .map(q => ({ ...q, subject: archive, graph: recoveryGraph }));
      const prior = `GRAPH ${iri(recoveryGraph)} { ${iri(archive)} ?rp ?ro }`;
      erase.push(prior);
      where.push(`VALUES ?rp { ${predicateValues} } ${prior}`);
      insert.push(`GRAPH ${iri(recoveryGraph)} { ${triples(seal)} }`);
      graphs.push(recoveryGraph);
    }
  }
  insert.push(`GRAPH ${iri(meta)} { ${triples(metadata)} }`);
  const update = `DELETE { ${erase.join(' ')} } INSERT { ${insert.join(' ')} }
    WHERE { { BIND(1 AS ?seed) } UNION { ${where.join(' } UNION { ')} } }`;
  if (Buffer.byteLength(update) > ATOMIC_ASSET_GROUP_MAX_UPDATE_BYTES) throw new Error('Public draft transaction too large');
  if (!await tryUpdateWithTouchedGraphs(store, update, graphs, { writtenGraphs: graphs }))
    throw new Error('Store does not support atomic public draft replacement');
}
