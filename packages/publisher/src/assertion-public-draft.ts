// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, assertSafeIri, assertSafeRdfTerm, isSafeIri,
  contextGraphMetaUri, createGraphKnowledgeAssetScope, isSwmMerkleExcludedQuad,
  knowledgeAssetLayerGraphUri, type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import { tryReplaceGraphAndSubjectAtomically, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { matchesReservation, type AssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import type { AssertionPromoteState } from './assertion-pull-source.js';
import { readAssertionScopedQuads } from './assertion-scoped-graphs.js';
import { validateGraphScopedPayloadAgainstSeal, type ResolvedAssertionSource } from './assertion-seal-recovery.js';
import { SWM_CURRENT_ASSERTION_PRED, VM_CURRENT_ASSERTION_PRED } from './metadata.js';

const DKG = 'http://dkg.io/ontology/';
type LoadedSeal = ResolvedAssertionSource['loadedSeal'];

export function validatePublicDraft(quads: readonly Quad[]): Quad[] {
  const next = quads.map(q => ({ ...q }));
  if (!next.length || next.some(q => q.graph)) throw new Error('Expected a nonempty public draft without named graphs');
  function iri(term: string) {
    if (!isSafeIri(assertSafeIri(term))) throw new Error('Expected an absolute RDF IRI');
  }
  for (const q of next) {
    iri(q.subject);
    iri(q.predicate);
    if (q.object.startsWith('"')) assertSafeRdfTerm(q.object);
    else iri(q.object);
  }
  return next;
}

interface DraftInput {
  store: TripleStore;
  contextGraphId: string;
  lifecycle: AssertionLifecycleRecord;
  previous?: Quad[];
  state: Exclude<AssertionPromoteState, { kind: 'blocked' }>;
  loadSeals(): Promise<LoadedSeal[]>;
  verifyShared(seal: LoadedSeal, operationId?: string): Promise<ResolvedAssertionSource | undefined>;
  readPublic(graph: string): Promise<Quad[]>;
  readPrivate(scope: GraphKnowledgeAssetScope): Promise<Quad[]>;
}

function unconfirmed() {
  return new Error('Offer source does not match the confirmed VM version and reservation');
}

async function confirmedVersion({ store, contextGraphId, lifecycle }: DraftInput): Promise<string> {
  if (!lifecycle.reservedUal) throw unconfirmed();
  const result = await store.query(`SELECT ?status ?version WHERE {
    GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> {
      <${assertSafeIri(lifecycle.reservedUal)}> <http://dkg.io/ontology/status> ?status ;
        <http://dkg.io/ontology/assertionVersion> ?version .
    }
  }`);
  if (result.type !== 'bindings' || result.bindings.length !== 1) throw unconfirmed();
  const row = result.bindings[0];
  if (row?.status !== '"confirmed"' || typeof row.version !== 'string') throw unconfirmed();
  const version = parseRdfLiteralTerm(row.version);
  if (version?.kind !== 'typed' || version.datatype !== 'http://www.w3.org/2001/XMLSchema#integer') throw unconfirmed();
  return version.value;
}

/** Run inside the lifecycle lock. A reopened SWM update can already have
 * displaced the prior VM archive. Recheck the durable workspace head in that
 * case. A merely finalized WM successor cannot authorize a VM replacement. */
export async function publicDraftSource(input: DraftInput): Promise<LoadedSeal | undefined> {
  const { contextGraphId, lifecycle, state, previous } = input;
  function single(predicate: string) {
    const rows = lifecycle.bindings.filter(row => row.p === predicate);
    if (rows.length > 1) throw unconfirmed();
    return rows[0]?.o;
  }
  const phase = single(DKG + 'state');
  const vm = single(VM_CURRENT_ASSERTION_PRED);
  const swm = single(SWM_CURRENT_ASSERTION_PRED);
  const shared = phase === '"promoted"' || (phase === '"created"' && swm && swm !== vm);
  if (!shared && !vm && state.kind === 'mutable' &&
      (!lifecycle.bindings.length || phase === '"created"' || phase === '"discarded"')) return undefined;
  if (!shared && (!vm || state.kind !== 'mutable')) throw unconfirmed();
  const version = shared ? undefined : await confirmedVersion(input);
  const expectedRoot = shared ? swm : vm;
  for (const loaded of await input.loadSeals()) {
    const { seal } = loaded;
    if (!seal.kaUal || !seal.assertionVersion || seal.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION
      || seal.kaUal !== lifecycle.reservedUal || seal.privateTripleCount !== 0
      || (expectedRoot && JSON.stringify(ethers.hexlify(seal.merkleRoot).slice(2)) !== expectedRoot)) continue;
    const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
    if (!matchesReservation(lifecycle, scope)) continue;
    if (shared) {
      const proof = await input.verifyShared(loaded, state.kind === 'swm-seal-unavailable' ? state.operationId : undefined);
      if (proof) return proof.loadedSeal;
      continue;
    }
    if (String(scope.assertionVersion) !== version) continue;
    if ((await input.readPrivate(scope)).length) throw new Error('Expected a public-only source');
    const graph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, scope);
    const projection = (await input.readPublic(graph)).filter(q => !isSwmMerkleExcludedQuad(q));
    if (!projection.length && !previous) {
      throw Object.assign(new Error('No exact VM content found for sealed KA'), { code: 'PULL_FROM_EMPTY_SOURCE' });
    }
    try {
      await validateGraphScopedPayloadAgainstSeal(seal, projection, [], 'vm-memory');
    } catch (error) {
      if (!previous) throw error;
      await validateGraphScopedPayloadAgainstSeal(seal, previous, [], 'local-vm-copy');
    }
    return loaded;
  }
  if (state.kind === 'swm-seal-unavailable') throw state.error;
  throw shared ? new Error('Cannot verify the current SWM offer') : unconfirmed();
}

/** Commit the WM payload and its identity together. Never drop a draft or
 * create a replacement lifecycle before the store has accepted both. */
export async function commitPublicDraft(
  store: TripleStore, graph: string, meta: string, subject: string, next: Quad[],
  retained: Quad[], created: Quad[], written: Quad[],
): Promise<void> {
  if ((await readAssertionScopedQuads(store, graph)).some(q => q.graph))
    throw new Error('Cannot replace a draft with named graphs');
  const lifecycle = created.filter(q => q.subject === subject);
  const replaced = await tryReplaceGraphAndSubjectAtomically(
    store, graph, next.map(q => ({ ...q, graph })), meta, subject,
    [...lifecycle, ...retained.filter(q => !lifecycle.some(row => row.predicate === q.predicate))],
  );
  if (!replaced) throw new Error('Store does not support atomic public draft replacement');
  await store.insert([...created.filter(q => q.subject !== subject), ...written,
    { subject: graph, predicate: DKG + 'memoryLayer', object: '"WM"', graph: meta }]);
}
