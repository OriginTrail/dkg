// SPDX-License-Identifier: Apache-2.0
import {
  ASSERTION_SEAL_PREDICATES, MemoryLayer, assertionLifecycleUri, contextGraphMetaUri, isSafeIri, parseContextGraphAssertionStorageUri, parseDeterministicKnowledgeAssetUal,
  sparqlIri, sparqlString,
} from '@origintrail-official/dkg-core';
import { RESERVED_UAL_PRED, VM_CURRENT_ASSERTION_PRED } from '@origintrail-official/dkg-publisher';
import type { Quad, QueryOptions, TripleStore } from '@origintrail-official/dkg-storage';
import { stripLifecycleLiteral } from '../assertion-finalize-lifecycle.js';
import { bareRoot } from '../internal/bare-root.js';

const DKG = 'http://dkg.io/ontology/';
const META_GRAPH = /^did:dkg:context-graph:(.+)\/_meta$/;
const SHARE_OPERATION_ID = `${DKG}shareOperationId`;
const NAMES_PER_REQUEST = 128;

interface OwnRows { readonly lifecycle: string; readonly seal: boolean; readonly event?: true; readonly asset?: OwnAsset }
export interface OwnAsset { readonly contextGraphId: string; readonly agentAddress: string; readonly name: string; readonly subGraphName?: string }

/** A version that is confirmed in this node's store. */
export interface ConfirmedVersionRef { readonly contextGraphId: string; readonly ual: string; readonly merkleRoot?: string }

export interface OwnAssetRecords {
  /** The page without the rows that this node has a record for. */
  readonly quads: Quad[];
  /** Assets that the member has as published in a version that the record here does not name as published. */
  readonly publishedElsewhere: OwnAsset[];
}

/**
 * What a member hands back of this node's own assets, left out of a synced
 * page. Members keep the lifecycle record and the seal of a shared asset and
 * serve them as metadata. An insert only adds rows, so an asset that its author
 * has reopened, discarded or shared again would get a second state and layer,
 * and refuse every change from then on. The author's own record decides. A node
 * that has no record of the name, for example after its store was lost, takes
 * what the member has.
 *
 * Whoever publishes a shared asset records that on their own node. Where that is
 * the curator, the author's node learns of it here: `publishedElsewhere` names
 * the assets, and the caller records it once it has the confirmed version.
 */
export async function withoutOwnAssetRecords(
  store: TripleStore, quads: Quad[], ownAuthors: () => Iterable<string | undefined>, options: QueryOptions = {},
): Promise<OwnAssetRecords> {
  // Other pages need no more than this.
  const records = quads.filter(({ graph, subject }) => META_GRAPH.test(graph)
    && (subject.startsWith('urn:dkg:assertion:') || subject.includes('/assertion/')));
  if (records.length === 0) return { quads, publishedElsewhere: [] };
  const authors = addressesOf(ownAuthors());
  const own = new Map<Quad, OwnRows>();
  const subjects = new Map<string, Set<string>>();
  for (const quad of records) {
    const rows = ownRows(quad, authors);
    if (!rows) continue;
    own.set(quad, rows);
    const inGraph = subjects.get(quad.graph) ?? new Set<string>();
    subjects.set(quad.graph, inGraph.add(rows.lifecycle));
    if (rows.seal) inGraph.add(quad.subject);
  }
  if (own.size === 0) return { quads, publishedElsewhere: [] };

  /** The subjects this node has rows of, with their states, memory layers, shares and published versions. */
  const held = new Map<string, { states: Set<string>; layers: Set<string>; shares: Set<string>; published: Set<string> }>();
  for (const [graph, wanted] of subjects) {
    const all = [...wanted];
    for (let at = 0; at < all.length; at += NAMES_PER_REQUEST) {
      // sparql-scan-allow: R4 -- one metadata graph; ?s is VALUES-bound to at most 128 exact subjects
      const result = await store.query(
        `SELECT DISTINCT ?s ?state ?layer ?share ?published WHERE {
          VALUES ?s { ${all.slice(at, at + NAMES_PER_REQUEST).map(sparqlIri).join(' ')} }
          GRAPH ${sparqlIri(graph)} { ?s ?p ?o . OPTIONAL { ?s <${DKG}state> ?state } OPTIONAL { ?s <${DKG}memoryLayer> ?layer }
            OPTIONAL { ?s <${SHARE_OPERATION_ID}> ?share } OPTIONAL { ?s <${VM_CURRENT_ASSERTION_PRED}> ?published } }
        }`,
        { ...options, source: 'agent.sync.ownAssetRecords' },
      );
      if (result.type !== 'bindings') throw new Error('Cannot read the records of the own assets in a synced page');
      for (const { s, state, layer, share, published } of result.bindings) {
        if (!s) continue;
        const rows = held.get(s) ?? { states: new Set<string>(), layers: new Set<string>(), shares: new Set<string>(), published: new Set<string>() };
        held.set(s, rows);
        if (state) rows.states.add(stripLifecycleLiteral(state)!);
        if (layer) rows.layers.add(stripLifecycleLiteral(layer)!);
        if (share) rows.shares.add(share);
        const root = rootOf(published);
        if (root) rows.published.add(root);
      }
    }
  }
  // A record names its last share, and so does the event of that share. A page can also have other events only.
  // A member can hold two shares of one name, when the same wallet made the other one on a second node: its event
  // stays out, or the next publish here would look for that share.
  const servedShares = new Map<string, string[]>();
  const shareOfEvent = new Map<string, string>();
  for (const [{ subject, predicate, object }, { lifecycle, event }] of own) {
    if (predicate !== SHARE_OPERATION_ID) continue;
    servedShares.set(lifecycle, [...servedShares.get(lifecycle) ?? [], object]);
    if (event) shareOfEvent.set(subject, object);
  }
  const events = await missingRows(store, records.filter(quad => {
    const rows = own.get(quad);
    const record = rows?.event && held.get(rows.lifecycle);
    const share = shareOfEvent.get(quad.subject);
    return record && record.states.size > 0 && record.shares.size > 0 && (share === undefined || record.shares.has(share))
      && (servedShares.get(rows!.lifecycle)?.some(served => record.shares.has(served)) ?? true);
  }), options);
  const kept: Quad[] = [];
  const states: Quad[] = [];
  const publishedElsewhere = new Map<string, OwnAsset>();
  for (const quad of quads) {
    const rows = own.get(quad);
    const record = rows && held.get(rows.lifecycle);
    // A page goes into the store in several steps. The state of a record that this node is getting
    // back goes last, so a record without one was cut short, and the next sync completes it.
    if (!rows || !record || record.states.size === 0) {
      (rows && quad.predicate === `${DKG}state` ? states : kept).push(quad);
    } else if (rows.seal) {
      // A page can end between the record and the seal of an asset that this node is getting back.
      if (!held.has(quad.subject) && (record.layers.has(MemoryLayer.SharedWorkingMemory)
        || record.layers.has(MemoryLayer.VerifiableMemory))) kept.push(quad);
    } else if (rows.asset && quad.predicate === VM_CURRENT_ASSERTION_PRED && !isRecorded(record, rootOf(quad.object))) {
      publishedElsewhere.set(rows.lifecycle, rows.asset);
    } else if (events.has(quad)) {
      // It can end between the record and its events as well. They add nothing that the record decides by.
      kept.push(quad);
    }
  }
  return { quads: [...kept, ...states], publishedElsewhere: [...publishedElsewhere.values()] };
}

/**
 * The own asset of this node that a confirmed version belongs to. None for an asset of another author, and none when its
 * record is up to date already.
 */
export async function findOwnAsset(
  store: TripleStore, { contextGraphId, ual, merkleRoot }: ConfirmedVersionRef, ownAuthors: () => Iterable<string | undefined>,
): Promise<OwnAsset | undefined> {
  const authors = addressesOf(ownAuthors());
  // Most of what is confirmed here belongs to others, and that needs no look at the store.
  if (!authors.has(parseDeterministicKnowledgeAssetUal(ual).agentAddress.toLowerCase())) return undefined;
  const [claim, ...others] = await readClaims(store, contextGraphId, ual, authors);
  return claim && others.length === 0 && !isRecorded(claim, bareRoot(merkleRoot)) ? claim.asset : undefined;
}

/**
 * Whether another own asset reserves the same UAL as this one. A store that an older version wrote can have that, and
 * then nothing says whose a published version is.
 */
export async function isClaimedTwice(
  store: TripleStore, contextGraphId: string, ual: string, ownAuthors: () => Iterable<string | undefined>,
): Promise<boolean> {
  return (await readClaims(store, contextGraphId, ual, addressesOf(ownAuthors()))).length > 1;
}

interface Claim { readonly asset: OwnAsset; readonly states: Set<string | undefined>; readonly published: Set<string | undefined> }

/** The own assets that reserve a UAL, each with what its record says. A record of another author can name the UAL too. */
async function readClaims(store: TripleStore, contextGraphId: string, ual: string, authors: ReadonlySet<string>): Promise<Claim[]> {
  const graph = contextGraphMetaUri(contextGraphId);
  const result = await store.query(
    `SELECT ?record ?state ?published WHERE { GRAPH ${sparqlIri(graph)} { ?record <${RESERVED_UAL_PRED}> ${sparqlString(ual)} .
      OPTIONAL { ?record <${DKG}state> ?state } OPTIONAL { ?record <${VM_CURRENT_ASSERTION_PRED}> ?published } } }`,
    { priority: 'background', source: 'agent.ownAssetRecords.byUal' },
  );
  if (result.type !== 'bindings') throw new Error('Cannot read the record of the own asset');
  const claims = new Map<string, Claim>();
  for (const { record: subject = '', state, published } of result.bindings) {
    const asset = ownRows({ graph, subject }, authors)?.asset;
    if (!asset) continue;
    const claim = claims.get(subject) ?? { asset, states: new Set(), published: new Set() };
    claims.set(subject, claim);
    claim.states.add(stripLifecycleLiteral(state));
    claim.published.add(rootOf(published));
  }
  return [...claims.values()];
}

/**
 * Binds `?asset` to the record and the seal of an asset. Of another author's asset a node can have the seal only.
 * Two graph blocks: Blazegraph refuses a UNION that is all of a GRAPH block when that block is a branch of a UNION.
 */
export const recordAndSealPattern = (contextGraphId: string, ual: string): string => {
  const graph = sparqlIri(contextGraphMetaUri(contextGraphId));
  return `{ GRAPH ${graph} { ?asset <${RESERVED_UAL_PRED}> ${sparqlString(ual)} } } UNION { GRAPH ${graph} { ?asset <${ASSERTION_SEAL_PREDICATES.KA_UAL}> ${sparqlIri(ual)} } }`;
};

/** The assets of these authors that the records and seals belong to. */
export function assetsOfRecords(contextGraphId: string, records: Iterable<string | undefined>, ofAuthors: Iterable<string>): OwnAsset[] {
  const graph = contextGraphMetaUri(contextGraphId);
  const authors = addressesOf(ofAuthors);
  const assets = new Map([...new Set(records)].flatMap((subject = '') => {
    const rows = ownRows({ graph, subject }, authors);
    return rows?.asset ? [[rows.lifecycle.toLowerCase(), rows.asset] as const] : [];
  }));
  return [...assets.values()];
}

const addressesOf = (authors: Iterable<string | undefined>) => new Set([...authors].flatMap(author => author ? [author.toLowerCase()] : []));
const rootOf = (literal?: string) => bareRoot(stripLifecycleLiteral(literal));

/**
 * Whether a record is done with the version: it names this root and no other, and then takes the asset off the shared
 * ones. Its writer does that last. A record that names several says nothing to its readers, so it is written again.
 */
const isRecorded = ({ states, published }: { states: ReadonlySet<string | undefined>; published: ReadonlySet<string | undefined> }, root?: string) =>
  root !== undefined && published.size === 1 && published.has(root) && !states.has('promoted');

/** Those of `quads`, all in metadata graphs, that the store does not have. */
async function missingRows(store: TripleStore, quads: readonly Quad[], options: QueryOptions): Promise<ReadonlySet<Quad>> {
  const missing = new Set(quads);
  for (const graph of new Set(quads.map(quad => quad.graph))) {
    const inGraph = quads.filter(quad => quad.graph === graph);
    const subjects = [...new Set(inGraph.map(quad => quad.subject))];
    const stored = new Set<string>();
    for (let at = 0; at < subjects.length; at += NAMES_PER_REQUEST) {
      // sparql-scan-allow: R4 -- one metadata graph; ?s is VALUES-bound to at most 128 exact subjects
      const result = await store.query(
        `SELECT ?s ?p ?o WHERE {
          VALUES ?s { ${subjects.slice(at, at + NAMES_PER_REQUEST).map(sparqlIri).join(' ')} }
          GRAPH ${sparqlIri(graph)} { ?s ?p ?o }
        }`,
        { ...options, source: 'agent.sync.ownAssetEvents' },
      );
      if (result.type !== 'bindings') throw new Error('Cannot read the events of the own assets in a synced page');
      for (const { s, p, o } of result.bindings) stored.add(`${s} ${p} ${o}`);
    }
    for (const quad of inGraph) if (stored.has(`${quad.subject} ${quad.predicate} ${quad.object}`)) missing.delete(quad);
  }
  return missing;
}

function ownRows({ graph, subject }: Pick<Quad, 'graph' | 'subject'>, authors: ReadonlySet<string>): OwnRows | undefined {
  const contextGraphId = META_GRAPH.exec(graph)?.[1];
  if (contextGraphId === undefined || !isSafeIri(subject)) return undefined;
  const records = `urn:dkg:assertion:${contextGraphId}:`;
  if (subject.startsWith(records)) {
    // `[<sub-graph>:]<author>:<name>`, then `/event/<id>` for an event of the record.
    const [first = '', second = ''] = subject.slice(records.length).split(':', 2);
    const inRoot = authors.has(first.toLowerCase());
    if (!inRoot && !authors.has(second.toLowerCase())) return undefined;
    const event = subject.indexOf('/event/', records.length);
    if (event >= 0) return { lifecycle: subject.slice(0, event), seal: false, event: true };
    const [agentAddress, subGraphName] = inRoot ? [first] : [second, first];
    const name = subject.slice(records.length + (inRoot ? '' : `${first}:`).length + agentAddress!.length + 1);
    return { lifecycle: subject, seal: false, asset: { contextGraphId, agentAddress: agentAddress!, name, subGraphName } };
  }
  // The seal is on `<context graph>/[<sub-graph>/]assertion/<author>/<name>`.
  const sealed = parseContextGraphAssertionStorageUri(subject);
  if (!sealed || !authors.has(sealed.agentAddress.toLowerCase())) return undefined;
  const { scope, agentAddress, name } = sealed;
  const subGraphName = scope.startsWith(`${contextGraphId}/`) ? scope.slice(contextGraphId.length + 1) : undefined;
  if (subGraphName === undefined && scope !== contextGraphId) return undefined;
  return { lifecycle: assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName), seal: true,
    asset: { contextGraphId, agentAddress, name, subGraphName } };
}
