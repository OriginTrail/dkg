// SPDX-License-Identifier: Apache-2.0
import {
  ASSERTION_SEAL_PREDICATES, DKGEvent, contextGraphAssertionUri, contextGraphMetaUri, parseDeterministicKnowledgeAssetUal,
  sparqlIri, sparqlString, type DeterministicKnowledgeAssetUalParts, type EventBus,
} from '@origintrail-official/dkg-core';
import {
  PROV_WAS_REVISION_OF, RESERVED_UAL_PRED, SWM_SHARE_COMPLETE_PRED, VM_CURRENT_ASSERTION_PRED, assertionLifecycleWriteLockKey, isVmPublishRunning,
  readAssertionLifecycleRecord, readConfirmedVersion, withKeyedLocks,
} from '@origintrail-official/dkg-publisher';
import { deleteByPatternWithoutCount, type Quad, type QueryOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import { stripLiteral } from './dkg-agent-utils.js';
import { packKnowledgeAssetIdFromIdentity } from './ka-identity.js';
import { priorAssertionQuads, priorAssertionUri } from './internal/named-ka-vm-lifecycle-mutation.js';
import { ownAuthorCheck, parseOwnLifecycleRecord, type OwnAssetHost, type OwnLifecycleRecord } from './own-lifecycle-record.js';

const DKG = 'http://dkg.io/ontology/';
const STATE = `${DKG}state`;
const PUBLISHED_UAL = `${DKG}publishedUal`;
const ASSERTION_VERSION = `${DKG}assertionVersion`;
const META_GRAPH = /^did:dkg:context-graph:(.+)\/_meta$/;
const ASSETS_PER_REQUEST = 128;
/** What the finalization handler reports once a version is confirmed in this node's store. */
export const VERIFIABLE_MEMORY_FINALIZED = 'verifiable_memory_finalized';

/**
 * Record in this node's own lifecycle records what another node has published.
 * In a graph where the curator publishes what members share, nothing else tells
 * the author's record: it would stay "shared", the asset would be offered for
 * publishing again, and its next version would be sealed as the first one.
 *
 * The proof is the confirmed version in this node's store, and only `ual`s
 * whose record is behind are changed.
 */
export async function settleOwnPublishes(
  host: Omit<OwnAssetHost, 'warn'>, contextGraphId: string, uals: Iterable<string>, options: QueryOptions = {},
): Promise<void> {
  const isOwnAuthor = ownAuthorCheck(host.ownAuthors);
  const own = new Map<string, DeterministicKnowledgeAssetUalParts>();
  for (const ual of uals) {
    const asset = parseUal(ual);
    if (asset && isOwnAuthor(asset.agentAddress)) own.set(asset.ual, asset);
  }
  const assets = [...own.values()];
  for (let at = 0; at < assets.length; at += ASSETS_PER_REQUEST) {
    const behind = await readRecordsBehind(host, contextGraphId, assets.slice(at, at + ASSETS_PER_REQUEST), options);
    for (const [lifecycle, asset] of behind) {
      const record = parseOwnLifecycleRecord(lifecycle, contextGraphId, isOwnAuthor);
      if (record) await settleOwnPublish(host, record, asset);
    }
  }
}

/** The assets that a synced page says are published, by context graph. */
export async function settleOwnPublishesIn(
  host: Omit<OwnAssetHost, 'warn'>, page: readonly Quad[], options: QueryOptions = {},
): Promise<void> {
  const published = new Map<string, Set<string>>();
  for (const { graph, subject, predicate, object } of page) {
    const ual = predicate === `${DKG}status` && object === '"confirmed"' ? subject
      : predicate === PUBLISHED_UAL ? stripLiteral(object) : undefined;
    const contextGraphId = ual && META_GRAPH.exec(graph)?.[1];
    if (contextGraphId) published.set(contextGraphId, (published.get(contextGraphId) ?? new Set()).add(ual));
  }
  for (const [contextGraphId, uals] of published) await settleOwnPublishes(host, contextGraphId, uals, options);
}

/** Settle an asset that has just been confirmed in this node's store. That stays so if the record cannot be changed now. */
export async function settleConfirmedAsset(
  host: OwnAssetHost, { contextGraphId, ual }: { readonly contextGraphId: string; readonly ual: string },
): Promise<void> {
  try {
    await settleOwnPublishes(host, contextGraphId, [ual]);
  } catch (error) {
    host.warn(`The record of ${ual} does not say yet that it is published: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Settle each own asset as soon as its version is confirmed here by other means than a sync. Returns the bus. */
export function settlingOwnPublishes(eventBus: EventBus, host: OwnAssetHost): EventBus {
  eventBus.on(DKGEvent.MEMORY_GRAPH_CHANGED, (data) => {
    const { operation, contextGraphId, ual } = (data ?? {}) as Record<string, unknown>;
    if (operation !== VERIFIABLE_MEMORY_FINALIZED || typeof contextGraphId !== 'string' || typeof ual !== 'string') return;
    void settleConfirmedAsset(host, { contextGraphId, ual });
  });
  return eventBus;
}

function parseUal(ual: string): DeterministicKnowledgeAssetUalParts | undefined {
  try {
    return parseDeterministicKnowledgeAssetUal(ual);
  } catch {
    return undefined;
  }
}

/** The records of `assets` that have another state than published. */
async function readRecordsBehind(
  { store }: Pick<OwnAssetHost, 'store'>, contextGraphId: string, assets: readonly DeterministicKnowledgeAssetUalParts[], options: QueryOptions,
): Promise<Map<string, DeterministicKnowledgeAssetUalParts>> {
  // sparql-scan-allow: R4 -- one metadata graph; ?reserved is VALUES-bound to at most 128 exact values
  const result = await store.query(
    `SELECT DISTINCT ?record ?reserved WHERE {
      VALUES ?reserved { ${assets.map(({ ual }) => sparqlString(ual)).join(' ')} }
      GRAPH ${sparqlIri(contextGraphMetaUri(contextGraphId))} {
        ?record <${RESERVED_UAL_PRED}> ?reserved ; <${STATE}> ?state .
        FILTER(?state != "published")
      }
    }`,
    { ...options, source: 'agent.ownPublish.recordsBehind' },
  );
  if (result.type !== 'bindings') throw new Error('Cannot read the records of the own published assets');
  const byUal = new Map(assets.map(asset => [asset.ual, asset]));
  return new Map(result.bindings.flatMap(({ record, reserved }) => {
    const asset = byUal.get(stripLiteral(reserved ?? ''));
    return record && asset ? [[record, asset] as const] : [];
  }));
}

const bareRoot = (term: string) => stripLiteral(term).replace(/^0x/i, '').toLowerCase();

/**
 * What the last share of an asset, or its finalized draft, contains. The record
 * has a pointer to it too, which is written a little after the share.
 */
async function readSealedRoots(store: TripleStore, graph: string, sealed: string): Promise<string[]> {
  const result = await store.query(
    `SELECT DISTINCT ?root WHERE { GRAPH ${sparqlIri(graph)} { ${sparqlIri(sealed)} <${ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT}> ?root } }`,
    { source: 'agent.ownPublish.seal' },
  );
  if (result.type !== 'bindings') throw new Error('Cannot read the seal of the own published asset');
  return [...new Set(result.bindings.flatMap(({ root }) => root ? [bareRoot(root)] : []))];
}

async function settleOwnPublish(
  host: Omit<OwnAssetHost, 'warn'>, record: OwnLifecycleRecord, asset: DeterministicKnowledgeAssetUalParts,
): Promise<void> {
  const { store } = host;
  const { contextGraphId, name, author, subGraphName, lifecycle } = record;
  const graph = contextGraphMetaUri(contextGraphId);
  const lock = assertionLifecycleWriteLockKey(contextGraphId, name, author, subGraphName);
  // A publish of this node records its own result, and must not find the lock taken for this.
  const isPublishing = () => isVmPublishRunning(host.publisher, lock);
  if (isPublishing()) return;
  await withKeyedLocks(host.writeLocks, [lock], async () => {
    if (isPublishing()) return;
    const [{ bindings }, sealed, confirmed] = await Promise.all([
      readAssertionLifecycleRecord(store, contextGraphId, author, name, subGraphName),
      readSealedRoots(store, graph, contextGraphAssertionUri(contextGraphId, author, name, subGraphName)),
      readConfirmedVersion(store, graph, asset.ual),
    ]);
    if (typeof confirmed === 'string') return;
    const values = (predicate: string) => bindings.filter(row => row.p === predicate).map(row => stripLiteral(row.o));
    const versions = values(ASSERTION_VERSION);
    const published = bindings.filter(row => row.p === VM_CURRENT_ASSERTION_PRED);
    const others = published.filter(row => bareRoot(row.o) !== confirmed.root);
    const priors = others.map(row => bareRoot(row.o)).filter(root => /^[0-9a-f]{64}$/.test(root));

    // Both states: an earlier sync added the publisher's copy of the record to this one.
    const isShared = values(STATE).every(state => state === 'promoted' || state === 'published')
      && sealed.length === 1 && sealed[0] === confirmed.root
      && versions.every(version => version === stripLiteral(confirmed.version));
    const rows = versions.length === 0
      ? [{ subject: lifecycle, predicate: ASSERTION_VERSION, object: confirmed.version, graph }] : [];
    if (isShared) {
      if (rows.length > 0) await store.insert(rows);
      await host.stampPublished({
        contextGraphId, agentAddress: author, name, subGraphName, publishedUal: asset.ual, merkleRoot: confirmed.root,
        packedKaId: packKnowledgeAssetIdFromIdentity(asset), priorAssertion: priors[0],
      });
      await deleteByPatternWithoutCount(store, { graph, subject: lifecycle, predicate: SWM_SHARE_COMPLETE_PRED });
      return;
    }
    // The author has gone on with a draft or another share, or has discarded the asset. That stays, and what comes next has
    // to know that it follows a published version.
    if (published.length > 0 && others.length === 0) return;
    // This node can have published a newer version that its store does not have as confirmed yet.
    const isPrior = bindings.some(row => row.p === PROV_WAS_REVISION_OF && row.o === priorAssertionUri(lifecycle, confirmed.root));
    if (isPrior && versions.some(version => Number(version) > Number(stripLiteral(confirmed.version)))) return;
    rows.push(...priors.flatMap(root => priorAssertionQuads(lifecycle, root, graph)));
    rows.push({ subject: lifecycle, predicate: VM_CURRENT_ASSERTION_PRED, object: sparqlString(confirmed.root), graph });
    if (values(PUBLISHED_UAL).length === 0) rows.push({ subject: lifecycle, predicate: PUBLISHED_UAL, object: sparqlString(asset.ual), graph });
    await store.insert(rows);
    // The older version goes last: a record that names none would have its next version sealed as the first one.
    if (others.length > 0) await store.delete(others.map(({ p, o }) => ({ subject: lifecycle, predicate: p, object: o, graph })));
  });
}
