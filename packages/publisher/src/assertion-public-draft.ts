// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, assertSafeIri, assertSafeRdfTerm, isSafeIri,
  contextGraphMetaUri, createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri, type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import type { AssertionSealArchive } from './assertion-seal-archive.js';
import { matchesReservation, type AssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import { readExactAssertionLayer, type AssertionPromoteState } from './assertion-pull-source.js';
import { assertionScopedHasQuads } from './assertion-scoped-graphs.js';
import { draftDigest, RECEIPT, type SealTransition } from './assertion-public-draft-commit.js';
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
  seals: LoadedSeal[];
  activeSubjects: string[];
  next: Quad[];
  graph: string;
  archive: AssertionSealArchive;
  shareComplete(): Promise<boolean>;
  verifyShared(seal: LoadedSeal, operationId: string | undefined): Promise<ResolvedAssertionSource | undefined>;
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

type PriorSource = { layer: 'local' } | { layer: 'vm'; root: string } |
  { layer: 'swm'; retainedRoot?: string };
type DraftPlan = { kind: 'reuse' } |
  { kind: 'replace'; digest: string; transition: SealTransition; requireUnsealed: boolean };

function priorSource(phase: string | undefined, vm: string | undefined, swm: string | undefined, input: DraftInput): PriorSource {
  if (phase === '"promoted"') return { layer: 'swm' };
  if (phase === '"created"' && swm && swm !== vm) return { layer: 'swm', retainedRoot: swm };
  if (input.state.kind !== 'mutable') throw unconfirmed();
  if (vm) return { layer: 'vm', root: vm };
  if (!input.lifecycle.bindings.length || phase === '"created"' || phase === '"discarded"') return { layer: 'local' };
  throw unconfirmed();
}

/** Run under the lifecycle lock. Validate every applicable layer before
 * comparing a sealed successor or a committed receipt with actual WM. */
export async function planPublicDraft(input: DraftInput): Promise<DraftPlan> {
  const { contextGraphId, lifecycle, state } = input;
  function single(predicate: string) {
    const rows = lifecycle.bindings.filter(row => row.p === predicate);
    if (rows.length > 1) throw unconfirmed();
    return rows[0]?.o;
  }
  const phase = single(DKG + 'state');
  const vm = single(VM_CURRENT_ASSERTION_PRED);
  const swm = single(SWM_CURRENT_ASSERTION_PRED);
  const source = priorSource(phase, vm, swm, input);
  const active = input.seals.filter(candidate => input.activeSubjects.includes(candidate.subject));
  const sealedDraft = active.length > 0 && phase === '"created"' && state.kind === 'mutable';
  if (await assertionScopedHasQuads(input.store, input.graph, 'named-only')) throw new Error('Cannot replace a draft with named graphs');
  let current: Quad[] | undefined;
  for (const { seal } of active) {
    if (seal.privateTripleCount !== 0 || seal.privateMerkleRoot) throw new Error('Cannot replace a private draft');
    if (!seal.kaUal || !seal.assertionVersion || seal.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION)
      throw unconfirmed();
    const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
    if (!matchesReservation(lifecycle, scope)) throw unconfirmed();
    if ((await input.readPrivate(scope)).length) throw new Error('Cannot replace a private draft');
    if (sealedDraft) {
      const graph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.WorkingMemory, scope);
      current = await input.readPublic(graph);
      await validateGraphScopedPayloadAgainstSeal(seal, current, [], 'sealed-wm');
    }
  }
  const transition = source.layer === 'swm' ? await sharedTransition(input, source.retainedRoot, sealedDraft)
    : source.layer === 'vm' ? await confirmedTransition(input, source.root) : {};
  const requireUnsealed = source.layer === 'local' && !sealedDraft;
  const digest = JSON.stringify(draftDigest(input.next));
  if (phase === '"created"' && (sealedDraft || single(RECEIPT) === digest)) {
    current ??= await input.readPublic(input.graph);
    if (JSON.stringify(draftDigest(current)) === digest) return { kind: 'reuse' };
  }
  return { kind: 'replace', digest, transition, requireUnsealed };
}

function* eligibleSeals(input: DraftInput) {
  for (const loaded of input.seals) {
    const { seal } = loaded;
    if (!seal.kaUal || !seal.assertionVersion || seal.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION
      || seal.kaUal !== input.lifecycle.reservedUal || seal.privateTripleCount !== 0 || seal.privateMerkleRoot) continue;
    const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
    if (matchesReservation(input.lifecycle, scope)) yield {
      loaded, scope, role: input.archive.role(loaded.subject),
      root: JSON.stringify(ethers.hexlify(seal.merkleRoot).slice(2)),
    };
  }
}

async function sharedTransition(input: DraftInput, retainedRoot: string | undefined, sealedDraft: boolean): Promise<SealTransition> {
  const { state, archive } = input;
  const complete = await input.shareComplete();
  for (const { loaded, role, root } of eligibleSeals(input)) {
    if (sealedDraft && role === 'active') continue;
    // Discard clears the completion flag. Reopening still needs both the
    // retained pointer and a matching durable head, in either archive slot.
    const retained = role !== 'active' && state.kind === 'mutable' && retainedRoot === root;
    if (!complete && !retained && !(sealedDraft && role === 'shared')) continue;
    const proof = await input.verifyShared(loaded, state.kind === 'swm-seal-unavailable' ? state.operationId : undefined);
    if (proof) return { copy: archive.plan(proof.loadedSeal, 'swm'), sharedRoot: root };
  }
  if (state.kind === 'swm-seal-unavailable') throw state.error;
  throw new Error('Cannot verify the current SWM offer');
}

async function confirmedTransition(input: DraftInput, expectedRoot: string): Promise<SealTransition> {
  const { contextGraphId, previous } = input;
  const version = await confirmedVersion(input);
  for (const { loaded, role, root, scope } of eligibleSeals(input)) {
    if (role === 'shared' || root !== expectedRoot || String(scope.assertionVersion) !== version) continue;
    const { seal } = loaded;
    const layer = await readExactAssertionLayer({
      contextGraphId, sourceLayer: 'vm', readPublicQuads: input.readPublic, readPrivateQuads: input.readPrivate,
    }, seal, scope);
    if (layer.privateCount) throw new Error('Expected a public-only source');
    try {
      await layer.validate();
    } catch (error) {
      if (!previous) throw error;
      await validateGraphScopedPayloadAgainstSeal(seal, previous, [], 'local-vm-copy');
    }
    return { copy: input.archive.plan(loaded, 'vm') };
  }
  throw unconfirmed();
}
