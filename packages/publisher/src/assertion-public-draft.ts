// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, assertSafeIri, assertSafeRdfTerm, formatSparqlTerm, isSafeIri,
  contextGraphAssertionUri, createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri, type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import { GraphManager, PrivateContentStore, type AtomicWriteGuard, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { workspaceKnowledgeAssetHeadSubject } from './workspace-metadata-subjects.js';
import { SWM_SHARE_COMPLETE_PRED } from './shared-memory-author-seal.js';
import { planSealCopies, type AssertionSealArchive, type SealSnapshot } from './assertion-seal-archive.js';
import { decodeAssertionLifecycleRecord, readLifecycleBindings, matchesReservation, publicDraftFacts, type AssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import { confirmedVmMatcher, displacedVmCopy, readExactAssertionLayer, type AssertionPromoteState } from './assertion-pull-source.js';
import { ASSERTION_NAMED_GRAPH_PREFIX, assertionScopedHasQuads, readAssertionScopedQuads } from './assertion-scoped-graphs.js';
import { draftReceipt, type SealTransition } from './assertion-public-draft-commit.js';
import { sharedSealOrder, selectSharedSeal, survivingSealMatches, validateGraphScopedPayloadAgainstSeal, type ResolvedAssertionSource } from './assertion-seal-recovery.js';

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

type DraftLifecycle = AssertionLifecycleRecord & (
  { kind: 'absent' } | { kind: 'reserved' } | { kind: 'unreserved'; oldGraph: string }
);

export async function readPublicDraftLifecycle(
  store: TripleStore, contextGraphId: string, author: string, name: string,
): Promise<DraftLifecycle> {
  const bindings = await readLifecycleBindings(store, contextGraphId, author, name);
  if (!bindings.length) return { kind: 'absent', bindings, hasKaId: false };
  const field = (key: string) => bindings.filter(row => row.p === 'http://dkg.io/ontology/' + key);
  const oldGraph = contextGraphAssertionUri(contextGraphId, author, name);
  // Only a name-keyed lifecycle without reservation or sharing evidence
  // can predate allocation. Numbered drafts require their original KA.
  const states = field('state');
  if (states.length === 1 && (states[0]?.o === '"created"' || states[0]?.o === '"discarded"')
    && field('assertionGraph').length === 1 && field('assertionGraph')[0]?.o === oldGraph
    && !['kaId', 'reservedUal', 'assertionVersion', 'swmCurrentAssertion', 'vmCurrentAssertion',
      'wmCurrentAssertion', 'publicDraftCommit', 'publicDraftDigest', 'publicDraftStoredDigest', 'draftVmBase'].some(key => field(key).length)) {
    return { kind: 'unreserved', oldGraph, bindings, hasKaId: false };
  }
  return { ...decodeAssertionLifecycleRecord(bindings, 'strict-reservation'), kind: 'reserved' };
}

interface DraftInput {
  store: TripleStore;
  contextGraphId: string;
  lifecycle: DraftLifecycle;
  previous?: Quad[];
  state: Exclude<AssertionPromoteState, { kind: 'blocked' }>;
  snapshot: SealSnapshot;
  next: Quad[];
  graph: string;
  archive: AssertionSealArchive;
  assertUnsealed(): Promise<void>;
  verifyShared(seal: LoadedSeal, operationId: string | undefined, readPublic: DraftInput['readPublic'],
    captureHead: (rows: { p: string; o: string }[]) => void): Promise<ResolvedAssertionSource | undefined>;
  readPublic(graph: string): Promise<Quad[]>;
  readPrivate(scope: GraphKnowledgeAssetScope): Promise<Quad[]>;
}

function unconfirmed() {
  return new Error('Offer source does not match the confirmed VM version and reservation');
}

type DraftPlan = { kind: 'reuse' } |
  { kind: 'replace'; digest: string; storedDigest: string; transition: SealTransition; current: Quad[] };

type PriorSource = { layer: 'local' } | { layer: 'vm' } |
  { layer: 'swm'; retainedRoot?: string; unknownBase?: boolean };

function priorSource({ phase, vm, swm, vmBase }: ReturnType<typeof publicDraftFacts>, mutable: boolean, hasRecord: boolean): PriorSource {
  if (phase === 'promoted') return { layer: 'swm' };
  if (phase === 'created' && swm && swm !== vm && (!vm || vmBase !== vm)) {
    return { layer: 'swm', retainedRoot: swm, unknownBase: mutable && !!vm && vmBase === undefined };
  }
  if (!mutable) throw new Error('Offer source does not match the confirmed VM version and reservation');
  if (vm) return { layer: 'vm' };
  if (!hasRecord || phase === 'created' || phase === 'discarded') return { layer: 'local' };
  throw new Error('Offer source does not match the confirmed VM version and reservation');
}

function reopenState(input: DraftInput) {
  const { lifecycle, state } = input;
  const facts = publicDraftFacts(lifecycle);
  const { phase, receipt } = facts;
  let source = priorSource(facts, state.kind === 'mutable', lifecycle.kind !== 'absent');
  const active = input.snapshot.seals.filter(candidate => input.snapshot.activeSubjects.includes(candidate.subject));
  const sealedDraft = active.length > 0 && phase === 'created' && state.kind === 'mutable';
  // Pre-marker VM pulls left a stale SWM pointer but only a VM archive.
  // Never bypass an available SWM seal or a newer draft receipt. The VM
  // transition still requires the confirmed version, reservation and payload.
  if (source.layer === 'swm' && source.unknownBase && !receipt) {
    const seals = [...eligibleSeals(input)];
    if (seals.some(({ role, root }) => role === 'original' && root === facts.vm)
      && !seals.some(({ role, root }) => role !== 'active' && root === facts.swm)) source = { layer: 'vm' };
  }
  return { source, active, sealedDraft, created: phase === 'created', receipt, storedReceipt: facts.storedReceipt };
}

/** Validate every applicable layer under the lifecycle lock before comparing
 * a sealed successor or a committed receipt with actual WM. */
export async function planPublicDraft(input: DraftInput): Promise<DraftPlan> {
  const { contextGraphId, lifecycle } = input;
  const { source, active, sealedDraft, created, receipt, storedReceipt } = reopenState(input);
  if (await assertionScopedHasQuads(input.store, input.graph, 'named-only')) throw new Error('Cannot replace a draft with named graphs');
  let current: Promise<Quad[]> | undefined;
  const workingMemory = () => current ??= input.readPublic(input.graph);
  const privateGraphs = new Set<string>();
  const privateStore = new PrivateContentStore(input.store, new GraphManager(input.store));
  for (const { seal } of active) {
    if (seal.privateTripleCount !== 0 || seal.privateMerkleRoot) throw new Error('Cannot replace a private draft');
    if (!seal.kaUal || !seal.assertionVersion || seal.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION)
      throw unconfirmed();
    const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
    if (!matchesReservation(lifecycle, scope)) throw unconfirmed();
    if ((await input.readPrivate(scope)).length) throw new Error('Cannot replace a private draft');
    privateGraphs.add(privateStore.knowledgeAssetPrivateGraphUri(contextGraphId, scope));
    if (sealedDraft) {
      const graph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.WorkingMemory, scope);
      if (graph !== input.graph) throw unconfirmed();
      await validateGraphScopedPayloadAgainstSeal(seal, await workingMemory(), [], 'sealed-wm');
    }
  }
  const digest = draftReceipt(input.next);
  let backendDigest: Promise<string> | undefined;
  const submittedAsStored = () => backendDigest ??= storedDraftReceipt(input.store, input.next);
  // The submission digest remains the idempotency key. Its companion
  // authenticates the prior stored RDF independently of the next request.
  const checkPrior = async () => {
    const wm = await workingMemory();
    if (!wm.length) return false;
    const observed = draftReceipt(wm);
    if (receipt) {
      if (storedReceipt) return observed === storedReceipt;
      // Legacy receipts have no companion. Only the original request
      // supplies enough evidence to reproduce its backend normalization.
      return observed === receipt || (receipt === digest && observed === await submittedAsStored());
    }
    return sealedDraft && observed === digest;
  };
  let verified: Promise<boolean> | undefined;
  const matches = () => verified ??= checkPrior();
  const transition: SealTransition = source.layer === 'swm' ? await sharedTransition(input, source.retainedRoot, sealedDraft, matches, receipt)
    : source.layer === 'vm' ? await confirmedTransition(input) : { kind: 'keep', guards: [] };
  // A successor seal can refer to a different private partition than the
  // confirmed version. Fence every empty partition whose seal will clear.
  for (const graph of privateGraphs) {
    if (!transition.guards.some(g => g.kind === 'graph' && g.graph === graph)) {
      transition.guards.push({ kind: 'graph', graph, quads: [] });
    }
  }
  if (source.layer === 'local' && !sealedDraft) await input.assertUnsealed();
  if (created && (receipt ? receipt === digest : sealedDraft) && await matches()) return { kind: 'reuse' };
  return { kind: 'replace', digest, storedDigest: await submittedAsStored(), transition,
    current: lifecycle.kind !== 'absent' ? await workingMemory() : [] };
}

function* eligibleSeals(input: DraftInput, candidates = input.snapshot.seals) {
  for (const loaded of candidates) {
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

async function sharedTransition(
  input: DraftInput, retainedRoot: string | undefined, sealedDraft: boolean, matches: () => Promise<boolean>, receipt?: string,
): Promise<SealTransition> {
  const { state, archive } = input;
  const complete = input.lifecycle.bindings.some(row => row.p === SWM_SHARE_COMPLETE_PRED);
  const order = sharedSealOrder(input.snapshot);
  const candidates = sealedDraft || state.kind === 'swm-seal-unavailable' ? order.archived : order.candidates;
  const selected = await selectSharedSeal(eligibleSeals(input, candidates), async ({ loaded, role, root, scope }): Promise<SealTransition | undefined> => {
    if (state.kind === 'swm-seal-unavailable' && !survivingSealMatches(input.snapshot, loaded, 'interrupted')) return undefined;
    // Discard clears the completion flag. Reopening still needs both the
    // retained pointer and a matching durable head, in either archive slot.
    const retained = role !== 'active' && state.kind === 'mutable' && retainedRoot === root;
    if (!complete && !retained && !(sealedDraft && role === 'shared')) return undefined;
    // Snapshot the physical partitions before verification. A delayed MODIFY
    // must still see the same workspace head and exact public payload.
    const swm = knowledgeAssetLayerGraphUri(input.contextGraphId, MemoryLayer.SharedWorkingMemory, scope);
    const manager = new GraphManager(input.store);
    const graph = manager.sharedMemoryMetaUri(input.contextGraphId);
    const subject = workspaceKnowledgeAssetHeadSubject(scope.ual);
    let captured = false;
    const guards: AtomicWriteGuard[] = [
      { kind: 'graph', graph: new PrivateContentStore(input.store, manager).knowledgeAssetPrivateGraphUri(input.contextGraphId, scope), quads: [] },
      { kind: 'empty-prefix', prefix: swm + ASSERTION_NAMED_GRAPH_PREFIX },
    ];
    // Verify the hydrated payload but compare the exact physical rows from
    // that same read, including any blob references, in the atomic UPDATE.
    const stored: Quad[] = [];
    const publicRows = await readAssertionScopedQuads(input.store, swm, stored);
    const proof = await input.verifyShared(loaded, state.kind === 'swm-seal-unavailable' ? state.operationId : undefined,
      async graph => {
        if (graph !== swm) throw new Error('Cannot verify a different SWM projection');
        return publicRows;
      }, bindings => {
        captured = true;
        guards.push({ kind: 'subject', graph, subject, bindings });
      });
    if (!captured) throw new Error('Cannot snapshot SWM head');
    if (proof) {
      const copies = await planSealCopies(archive, proof.loadedSeal, 'swm', async () => {
        const payload: Quad[] = [];
        const displaced = await displacedVmCopy({
          store: input.store, contextGraphId: input.contextGraphId,
          readPublicQuads: graph => readAssertionScopedQuads(input.store, graph, payload),
          readPrivateQuads: input.readPrivate,
        }, archive, input.lifecycle, input.snapshot.seals);
        if (!displaced?.copy) return;
        guards.push(displaced.confirmation,
          { kind: 'graph', graph: displaced.graph, quads: payload },
          { kind: 'empty-prefix', prefix: displaced.graph + ASSERTION_NAMED_GRAPH_PREFIX });
        return displaced.copy;
      });
      guards.push({ kind: 'graph', graph: swm, quads: stored });
      return { kind: 'shared', guards, copies, root: ethers.hexlify(loaded.seal.merkleRoot) };
    }
    // Only a committed draft may outlive its prior SWM projection. Never
    // treat a partial, changed or private projection as retired.
    if (retained && receipt) {
      if (!publicRows.length && !await assertionScopedHasQuads(input.store, swm) && !(await input.readPrivate(scope)).length) {
        guards.push({ kind: 'graph', graph: swm, quads: [] });
        if (await matches()) return { kind: 'retire-shared', guards };
      }
    }
    return undefined;
  });
  if (selected) return selected;
  if (state.kind === 'swm-seal-unavailable') throw state.error;
  throw new Error('Cannot verify the current SWM offer');
}

async function confirmedTransition(input: DraftInput): Promise<SealTransition> {
  const { contextGraphId, previous } = input;
  const confirmation = await confirmedVmMatcher(input.store, contextGraphId, input.lifecycle);
  if (!confirmation) throw unconfirmed();
  const matching = [...eligibleSeals(input)].filter(({ loaded }) => confirmation.matches(loaded.seal));
  // A shared-only proof cannot authenticate a cached VM projection. Prefer
  // the matching active or VM seal if both survived interrupted cleanup.
  const candidate = matching.find(({ role }) => role !== 'shared') ?? matching[0];
  if (candidate) {
    const { loaded, role, scope } = candidate;
    const { seal } = loaded;
    const stored: Quad[] = [];
    const layer = await readExactAssertionLayer({
      contextGraphId, sourceLayer: 'vm',
      readPublicQuads: graph => readAssertionScopedQuads(input.store, graph, stored), readPrivateQuads: input.readPrivate,
    }, seal, scope);
    if (layer.privateCount) throw new Error('Expected a public-only source');
    const privateGraph = new PrivateContentStore(input.store, new GraphManager(input.store))
      .knowledgeAssetPrivateGraphUri(contextGraphId, scope);
    const guards: AtomicWriteGuard[] = [{ kind: 'graph', graph: privateGraph, quads: [] }];
    try {
      await layer.validate();
      guards.push({ kind: 'graph', graph: layer.sourceGraph, quads: stored },
        { kind: 'empty-prefix', prefix: layer.sourceGraph + ASSERTION_NAMED_GRAPH_PREFIX });
    } catch (error) {
      // A shared-only proof needs live VM payload as well as exact confirmation.
      if (!previous || role === 'shared') throw error;
      await validateGraphScopedPayloadAgainstSeal(seal, previous, [], 'local-vm-copy');
    }
    return { kind: 'vm', guards, guard: confirmation.guard, copies: await planSealCopies(input.archive, loaded, 'vm', async () => undefined), root: ethers.hexlify(seal.merkleRoot) };
  }
  throw unconfirmed();
}

// Ask this backend how it represents typed terms before committing.
// Lexical stores keep their exact spelling and no JS number conversion occurs.
async function storedDraftReceipt(store: TripleStore, next: Quad[]): Promise<string> {
  const terms = [...new Set(next.map(q => q.object).filter(term => term.startsWith('"') && term.includes('"^^<')))];
  if (!terms.length) return draftReceipt(next);
  const normalized = new Map<string, string>();
  for (let start = 0; start < terms.length; start += 64) {
    const batch = terms.slice(start, start + 64);
    const rows = batch.map((term, i) => `(<urn:term:${i}> ${formatSparqlTerm(term, { position: 'object' })})`).join(' ');
    const result = await store.query(`SELECT ?id ?value WHERE { VALUES (?id ?value) { ${rows} } }`);
    if (result.type !== 'bindings' || result.bindings.length !== batch.length) throw new Error('Cannot resolve stored offer terms');
    for (const [index, term] of batch.entries()) {
      const value = result.bindings.find(row => row.id === 'urn:term:' + index)?.value;
      if (typeof value !== 'string') throw new Error('Cannot resolve stored offer term');
      normalized.set(term, value);
    }
  }
  return draftReceipt(next.map(q => ({ ...q, object: normalized.get(q.object) ?? q.object })));
}
