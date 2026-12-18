// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, assertSafeIri, assertSafeRdfTerm, isSafeIri,
  contextGraphMetaUri, createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri, type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import { tryReplaceGraphAndSubjectAtomically, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { matchesReservation, type AssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import { readExactAssertionLayer, type AssertionPromoteState } from './assertion-pull-source.js';
import { assertionScopedHasQuads, readAssertionScopedQuads } from './assertion-scoped-graphs.js';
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
  recoverySubject: string;
  next: Quad[];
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
export async function publicDraftSource(input: DraftInput): Promise<{ loaded: LoadedSeal; shared: boolean } | 'resume' | undefined> {
  const { contextGraphId, lifecycle, state, previous } = input;
  function single(predicate: string) {
    const rows = lifecycle.bindings.filter(row => row.p === predicate);
    if (rows.length > 1) throw unconfirmed();
    return rows[0]?.o;
  }
  const phase = single(DKG + 'state');
  const vm = single(VM_CURRENT_ASSERTION_PRED);
  const swm = single(SWM_CURRENT_ASSERTION_PRED);
  const shared = phase === '"promoted"' || (phase === '"created"' && !!swm && swm !== vm);
  const active = input.seals.filter(candidate => candidate.subject !== input.recoverySubject);
  for (const { seal } of active) {
    if (seal.privateTripleCount !== 0 || seal.privateMerkleRoot) throw new Error('Cannot replace a private draft');
    if (!seal.kaUal || !seal.assertionVersion || seal.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION)
      throw unconfirmed();
    const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
    if (!matchesReservation(lifecycle, scope)) throw unconfirmed();
    if ((await input.readPrivate(scope)).length) throw new Error('Cannot replace a private draft');
    if (!shared && !vm && phase === '"created"' && state.kind === 'mutable') {
      const graph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.WorkingMemory, scope);
      await validateGraphScopedPayloadAgainstSeal(seal, await input.readPublic(graph), [], 'sealed-wm');
      await validateGraphScopedPayloadAgainstSeal(seal, input.next, [], 'requested-offer');
    }
  }
  if (active.length && !shared && !vm && phase === '"created"' && state.kind === 'mutable') return 'resume';
  if (!shared && !vm && state.kind === 'mutable' &&
      (!lifecycle.bindings.length || phase === '"created"' || phase === '"discarded"')) return undefined;
  if (!shared && (!vm || state.kind !== 'mutable')) throw unconfirmed();
  const version = shared ? undefined : await confirmedVersion(input);
  const expectedRoot = shared ? swm : vm;
  for (const loaded of input.seals) {
    const { seal } = loaded;
    if (!seal.kaUal || !seal.assertionVersion || seal.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION
      || seal.kaUal !== lifecycle.reservedUal || seal.privateTripleCount !== 0
      || (expectedRoot && JSON.stringify(ethers.hexlify(seal.merkleRoot).slice(2)) !== expectedRoot)) continue;
    const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
    if (!matchesReservation(lifecycle, scope)) continue;
    if (shared) {
      const proof = await input.verifyShared(loaded, state.kind === 'swm-seal-unavailable' ? state.operationId : undefined);
      if (proof) return { loaded: proof.loadedSeal, shared };
      continue;
    }
    if (String(scope.assertionVersion) !== version) continue;
    await readExactAssertionLayer({
      contextGraphId, sourceLayer: 'vm', readPublicQuads: input.readPublic, readPrivateQuads: input.readPrivate,
    }, seal, scope, { previous });
    return { loaded, shared };
  }
  if (state.kind === 'swm-seal-unavailable') throw state.error;
  throw shared ? new Error('Cannot verify the current SWM offer') : unconfirmed();
}

const pending = DKG + 'pendingPublicDraft';
function digest(rows: Quad[]) {
  const terms = rows.map(q => JSON.stringify([q.subject, q.predicate, q.object]));
  return ethers.id(JSON.stringify([...new Set(terms)].sort()));
}

/** A short receipt is written with the replacement. Retrying the same draft
 * completes its companion writes using the original event identities. No
 * caller-supplied event quads are deserialized from lifecycle data. */
export async function commitPublicDraft(
  store: TripleStore,
  draft: { graphUri: string; metaGraph: string; lifecycleSubject: string; preserved: Quad[]; lifecycleQuads: Quad[] },
  record: AssertionLifecycleRecord, next: Quad[], source: { loaded: LoadedSeal; shared: boolean } | undefined,
  written: (count: number) => Quad[], clear: () => Promise<void>,
): Promise<void> {
  const { graphUri: graph, metaGraph: meta, lifecycleSubject: subject, preserved, lifecycleQuads: created } = draft;
  if (await assertionScopedHasQuads(store, graph, 'named-only'))
    throw new Error('Cannot replace a draft with named graphs');
  const receipts = record.bindings.filter(row => row.p === pending);
  const hash = digest(next);
  async function complete(object: string) {
    const parts = /^"(0x[0-9a-f]{64}):(\d{13}):(\d+):([0-9a-f]{32})"$/.exec(object);
    if (!parts) throw new Error('Invalid public draft receipt');
    const [, payload, time, count, nonce] = parts;
    const stamp = new Date(Number(time)).toISOString();
    const event = (rows: Quad[], kind: string) => rows.map(q => ({
      ...q, subject: `${subject}/event/${nonce}-${kind}`,
      object: q.predicate === 'http://www.w3.org/ns/prov#startedAtTime'
        ? `"${stamp}"^^<http://www.w3.org/2001/XMLSchema#dateTime>` : q.object,
    }));
    try {
      await store.insert([...event(created.filter(q => q.subject !== subject), 'created'),
        ...event(written(Number(count)), 'written'),
        { subject: graph, predicate: DKG + 'memoryLayer', object: '"WM"', graph: meta }]);
      if (source) await clear();
      await store.delete([{ subject, predicate: pending, object, graph: meta }]);
    } catch (cause) {
      throw Object.assign(new Error(`Public draft committed, completion pending: ${String(cause)}`, { cause }),
        { code: 'PUBLIC_DRAFT_COMMITTED_PENDING' });
    }
    return payload;
  }
  if (receipts.length) {
    if (receipts.length !== 1 || !receipts[0].o.startsWith(`"${digest(await readAssertionScopedQuads(store, graph))}:`))
      throw new Error('Public draft changed during recovery');
    if (await complete(receipts[0].o) === hash) return;
  }
  const lifecycle = created.filter(q => q.subject === subject);
  const receipt = JSON.stringify(`${hash}:${Date.now()}:${next.length}:${ethers.hexlify(ethers.randomBytes(16)).slice(2)}`);
  lifecycle.push({ subject, predicate: pending, object: receipt, graph: meta });
  if (source?.shared && !preserved.some(q => q.predicate === SWM_CURRENT_ASSERTION_PRED)) {
    lifecycle.push({ subject, predicate: SWM_CURRENT_ASSERTION_PRED, graph: meta,
      object: JSON.stringify(ethers.hexlify(source.loaded.seal.merkleRoot).slice(2)) });
  }
  const replaced = await tryReplaceGraphAndSubjectAtomically(
    store, graph, next.map(q => ({ ...q, graph })), meta, subject,
    [...lifecycle, ...preserved.filter(q => !lifecycle.some(row => row.predicate === q.predicate))],
  );
  if (!replaced) throw new Error('Store does not support atomic public draft replacement');
  await complete(receipt);
}
