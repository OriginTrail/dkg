// SPDX-License-Identifier: Apache-2.0

/**
 * The end of a share that reached this node through its author's signed list
 * alone. Such a share has no operation, so the rest of the clean-up never sees
 * it. This node counts its age from its arrival here, applies its own limit,
 * and remembers that the share has expired: the row stays on the list for as
 * long as the author's node keeps the share, and each new list names it again.
 *
 * What goes is exactly the row's content with the row's seal. An asset that an
 * operation or a head describes is left to the rest of the clean-up. The lists
 * of authors whose key is on this node are left out, as are private graphs.
 *
 * The mark is written before the content is removed. A round that was cut short
 * leaves `leaving` entries, and the next one completes them.
 *
 * Which shares the rest of the clean-up has removed is kept in memory until
 * their lists have had a complete turn. After a restart in between, their rows
 * expire by their own arrival.
 */
import {
  contextGraphSharedMemoryMetaUri, decodeOpaqueKaBundleV1, parseCanonicalGraphScopedAuthorSealV1, sparqlIri, sparqlString, unpackDeterministicRootlessKnowledgeAssetId,
  type AuthorCatalogRowV1, type AuthorCatalogScopeV1, type CanonicalDeterministicUalV1, type ContextGraphIdV1, type EvmAddressV1, type OperationContext,
} from '@origintrail-official/dkg-core';
import { swmKaWriteLockKey, withKeyedLocks, type DKGPublisher } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';

import type { DKGAgent } from '../dkg-agent.js';
import { stripLiteral } from '../dkg-agent-utils.js';
import { hasOpenPublish, runningPublishes } from '../late-publish-record.js';
import { createMainThreadTimeSlice } from '../main-thread-time-slice.js';
import { readRfc64AppliedCatalogV1 } from '../rfc64/applied-catalog-authority-transition-v1.js';
import { deriveRfc64PublicSwmGraphV1 } from '../rfc64/catalog-semantic-authority-transition-v1.js';
import type { AppliedCatalogHeadSnapshotV1 } from '../rfc64/inventory-v1/index.js';
import { listedArrivalKeyV1, type ListedArrivalV1, type ListedArrivalsV1 } from '../rfc64/listed-arrival-store-v1.js';
import type { Rfc64PersistenceV1 } from '../rfc64/persistence-v1.js';
import type { Rfc64PublicCatalogServiceV1 } from '../rfc64/public-catalog-service-v1.js';
import { listedShareIsInUseV1 } from './expired-inventory-row.js';
import { removeListedContentV1 } from './returned-listed-content.js';

/** Copies that one round looks at under their locks. */
export const LISTED_COPIES_PER_ROUND = 200;
/** Assets or graphs named in one request. */
const NAMES_PER_REQUEST = 100;
/** The entries of an author without a list here stay this long: a registration ends one list and starts another. */
const KEPT_WITHOUT_A_LIST_MS = 30 * 24 * 60 * 60_000;
/** A copy that was not the row's is looked at again after this time. */
const ASK_AGAIN_MS = 24 * 60 * 60_000;
/** An arrival that no round has asked for in this time belongs to a list that is left out. */
const FORGET_ARRIVAL_MS = 60 * 60_000;
/** A removed share is remembered for lists that cannot be read no longer than this. */
const KEEP_REMOVED_MS = 24 * 60 * 60_000;
const DKG = 'http://dkg.io/ontology/';
const HEAD = '#dkg-swm-head';

/** Those of `graphs` that have content. */
export async function graphsWithContentV1(store: TripleStore, graphs: readonly string[]): Promise<ReadonlySet<string>> {
  const found = new Set<string>();
  for (let at = 0; at < graphs.length; at += NAMES_PER_REQUEST) {
    // Not `SELECT DISTINCT ?g` over the rows: with two or more graphs named, Blazegraph finds nothing then.
    // sparql-scan-allow: R2 -- ?g is VALUES-bound to at most 100 graphs of one asset each, nearly all of them empty
    const result = await store.query(
      `SELECT ?g WHERE { VALUES ?g { ${graphs.slice(at, at + NAMES_PER_REQUEST).map(sparqlIri).join(' ')} } FILTER EXISTS { GRAPH ?g { ?s ?p ?o } } }`,
      { source: 'agent.listedCopies.contentIsBack' },
    );
    if (result.type !== 'bindings') throw new Error('The expired shares cannot be compared with the store');
    for (const { g } of result.bindings) if (g) found.add(g);
  }
  return found;
}

/** Those of `kaUals` that an operation or a head describes. Asked for together: on most nodes that is nearly all of them. */
export async function describedAssetsV1(store: TripleStore, contextGraphId: string, kaUals: readonly string[]): Promise<ReadonlySet<string>> {
  const found = new Set<string>();
  const assets = [...new Set(kaUals)];
  const meta = sparqlIri(contextGraphSharedMemoryMetaUri(contextGraphId));
  for (let at = 0; at < assets.length; at += NAMES_PER_REQUEST) {
    const part = assets.slice(at, at + NAMES_PER_REQUEST);
    // DISTINCT is right here because of the two branches: with either of them alone, Blazegraph would find too little.
    const result = await store.query(
      `SELECT DISTINCT ?name WHERE {
        { VALUES ?name { ${part.flatMap(ual => [sparqlIri(ual), sparqlString(ual)]).join(' ')} } GRAPH ${meta} { ?operation <${DKG}kaUal> ?name } }
        UNION { VALUES ?name { ${part.map(ual => sparqlIri(`${ual}${HEAD}`)).join(' ')} } GRAPH ${meta} { ?name <${DKG}shareOperationId> ?id } }
      }`,
      { source: 'agent.listedCopies.described' },
    );
    if (result.type !== 'bindings') throw new Error(`The shares of "${contextGraphId}" cannot be read`);
    for (const { name } of result.bindings) if (name) found.add(stripLiteral(name).replace(HEAD, ''));
  }
  return found;
}

/** What this needs of the agent. A node without a data directory has no signed lists. */
interface ListedCopyNode {
  readonly store: TripleStore;
  readonly publisher: DKGPublisher;
  readonly rfc64PersistenceV1?: Pick<Rfc64PersistenceV1, 'inventory' | 'controlObjects' | 'kaBundles' | 'listedArrivals'>;
  readonly rfc64PublicCatalogServiceV1?: Pick<Rfc64PublicCatalogServiceV1, 'acceptedPolicySnapshot'>;
  readonly defaultAgentAddress?: string;
  listLocalAgents(): readonly Readonly<{ agentAddress: string }>[];
}

export interface ListedCopyExpiryInput {
  readonly agent: DKGAgent;
  readonly log: { info(ctx: OperationContext, message: string): void; warn(ctx: OperationContext, message: string): void };
  readonly ctx: OperationContext;
  readonly writeLocks: Map<string, Promise<void>>;
  readonly now: number;
  readonly ttlMs: number;
  /** What is left of the round's bound. */
  readonly budget: number;
  /** By graph, the assets whose shares this round has removed: they have expired, whenever their rows arrived. */
  readonly gone: ReadonlyMap<string, ReadonlySet<string>>;
}

interface ListedCopy { readonly scope: Readonly<AuthorCatalogScopeV1>; readonly row: Readonly<AuthorCatalogRowV1>; readonly kaUal: CanonicalDeterministicUalV1 }
type AppliedList = Awaited<ReturnType<typeof readRfc64AppliedCatalogV1>>;
/** One author in one graph: the entries that are kept, and the lists that are applied. */
interface Lane { kept: ListedArrivalsV1; readonly heads: readonly AppliedCatalogHeadSnapshotV1[]; copies?: ReadonlyMap<string, ListedCopy> }

interface Remembered {
  /** Lists that are left out, by their heads. */
  readonly leftOut: Set<string>;
  /** Lanes whose expired entries this process has compared with the store. */
  readonly compared: Set<string>;
  /** Copies that were not the row's, and when to look again. */
  readonly askAgainAt: Map<string, number>;
  /** Copies whose removal failed. They come last, so that they never keep the others from their turn. */
  readonly failed: Set<string>;
  /** By graph, the assets whose shares have been removed and whose lists had no complete turn since; with the time. */
  readonly gone: Map<string, Map<string, number>>;
}
const rememberedByAgent = new WeakMap<DKGAgent, Remembered>();

function rememberedBy(agent: DKGAgent): Remembered {
  const remembered = rememberedByAgent.get(agent) ?? { leftOut: new Set(), compared: new Set(), askAgainAt: new Map(), failed: new Set(), gone: new Map() };
  rememberedByAgent.set(agent, remembered);
  return remembered;
}

/** For a round that ends before the lists have their turn. */
export function rememberRemovedSharesV1(agent: DKGAgent, removed: ListedCopyExpiryInput['gone'], now: number): void {
  const { gone } = rememberedBy(agent);
  for (const [graph, assets] of gone) {
    for (const [asset, at] of assets) if (at <= now - KEEP_REMOVED_MS) assets.delete(asset);
    if (assets.size === 0) gone.delete(graph);
  }
  for (const [graph, assets] of removed) {
    const kept = gone.get(graph) ?? new Map<string, number>();
    gone.set(graph, kept);
    for (const asset of assets) kept.set(asset, now);
  }
}

/** Returns the number of copies removed. A list that cannot be read keeps its copies; the others have their turn. */
export async function expireListedCopiesV1(input: ListedCopyExpiryInput): Promise<number> {
  const node = input.agent as unknown as ListedCopyNode;
  if (node.rfc64PersistenceV1 === undefined) return 0;
  const run = new ListedCopyExpiry(input, node, node.rfc64PersistenceV1);
  return run.run();
}

class ListedCopyExpiry {
  private readonly remembered: Remembered;
  private readonly failures: unknown[] = [];
  private budget: number;
  private moreWaiting = false;
  /** The graphs with a list that had no complete turn; all of them when it is not known which. */
  private readonly unfinished = new Set<string>();
  private allUnfinished = false;
  /** Rows are walked and copies removed in slices, between which timers and I/O have their turn. */
  private readonly turn = createMainThreadTimeSlice();

  constructor(
    private readonly input: ListedCopyExpiryInput,
    private readonly node: ListedCopyNode,
    private readonly persistence: NonNullable<ListedCopyNode['rfc64PersistenceV1']>,
  ) {
    this.budget = Math.min(LISTED_COPIES_PER_ROUND, input.budget);
    this.remembered = rememberedBy(input.agent);
    rememberRemovedSharesV1(input.agent, input.gone, input.now);
    const { askAgainAt } = this.remembered;
    for (const [key, at] of askAgainAt) if (at <= input.now) askAgainAt.delete(key);
  }

  async run(): Promise<number> {
    const { log, ctx, now } = this.input;
    let removed = 0;
    try {
      const lanes = await this.lanes(this.ownAuthors());
      this.persistence.listedArrivals.dropNoted(now - FORGET_ARRIVAL_MS);
      for (const lane of lanes) {
        try {
          removed += await this.expire(lane);
        } catch (error) {
          this.failures.push(error);
          this.unfinished.add(lane.kept.contextGraphId);
        }
      }
    } catch (error) {
      this.failures.push(error);
      this.allUnfinished = true;
    }
    const { gone } = this.remembered;
    if (!this.allUnfinished) for (const graph of gone.keys()) if (!this.unfinished.has(graph)) gone.delete(graph);
    if (removed > 0) {
      log.info(ctx, `SWM cleanup removed ${removed} expired share(s) that came through a signed list${this.moreWaiting ? '; more are waiting and the next run goes on' : ''}`);
    }
    if (this.failures.length > 0) {
      const [first] = this.failures;
      log.warn(ctx, `SWM cleanup: ${this.failures.length} signed list(s) had no complete turn, and the next run goes on with them: ${first instanceof Error ? first.message : String(first)}`);
    }
    return removed;
  }

  private ownAuthors(): ReadonlySet<string> {
    const addresses = [this.node.defaultAgentAddress, ...this.node.listLocalAgents().map(({ agentAddress }) => agentAddress)];
    return new Set(addresses.flatMap(address => (address ? [address.toLowerCase()] : [])));
  }

  /** Brings the entries in step with the applied lists. Of an author with a list that cannot be read, nothing changes and nothing goes. */
  private async lanes(own: ReadonlySet<string>): Promise<Lane[]> {
    const { inventory, listedArrivals } = this.persistence;
    const heads = inventory.listAppliedCatalogHeadsV1();
    const { leftOut } = this.remembered;
    const current = new Set(heads.map(headKey));
    for (const key of leftOut) if (!current.has(key)) leftOut.delete(key);
    const keptByScope = new Map(listedArrivals.list().flatMap(kept => Object.keys(kept.heads).map(scope => [scope, kept] as const)));
    // A list that cannot be read, or whose policy is not known yet: its author in its graph, or in all while the graph is not known.
    const unread = new Set<string>();
    const leaveUnread = (contextGraphId: string | undefined, authorAddress: string) => {
      unread.add(contextGraphId === undefined ? authorAddress : laneKey(contextGraphId, authorAddress));
      if (contextGraphId === undefined) this.allUnfinished = true;
      else this.unfinished.add(contextGraphId);
    };
    const isUnread = (key: string, authorAddress: string) => unread.has(key) || unread.has(authorAddress);
    const groups = new Map<string, { contextGraphId: ContextGraphIdV1; authorAddress: EvmAddressV1; heads: AppliedCatalogHeadSnapshotV1[]; lists: AppliedList[] }>();
    for (const head of heads) {
      await this.turn();
      if (own.has(head.authorAddress) || leftOut.has(headKey(head))) continue;
      const kept = keptByScope.get(head.catalogScopeDigest);
      try {
        const list = kept?.heads[head.catalogScopeDigest] === head.currentCatalogHeadDigest ? undefined : await this.read(head);
        const { contextGraphId, authorAddress } = list?.scope ?? kept!;
        const key = laneKey(contextGraphId, authorAddress);
        const takesPart = list === undefined || this.takesPart(list.scope);
        if (takesPart === undefined) leaveUnread(contextGraphId, authorAddress);
        if (takesPart === false) leftOut.add(headKey(head));
        if (!takesPart) continue;
        const group = groups.get(key) ?? { contextGraphId, authorAddress, heads: [], lists: [] };
        groups.set(key, group);
        group.heads.push(head);
        if (list !== undefined) group.lists.push(list);
      } catch (error) {
        this.failures.push(error);
        leaveUnread(kept?.contextGraphId, head.authorAddress);
      }
    }

    const lanes: Lane[] = [];
    const keptByLane = new Map(listedArrivals.list().map(kept => [laneKey(kept.contextGraphId, kept.authorAddress), kept]));
    for (const [key, group] of groups) {
      if (isUnread(key, group.authorAddress)) continue;
      const lane: Lane = { kept: keptByLane.get(key)
        ?? { contextGraphId: group.contextGraphId, authorAddress: group.authorAddress, heads: {}, endedAt: null, entries: [] }, heads: group.heads };
      const applied = Object.keys(lane.kept.heads);
      try {
        if (group.lists.length > 0 || applied.length !== group.heads.length || lane.kept.endedAt !== null) await this.refresh(lane);
        lanes.push(lane);
      } catch (error) {
        this.failures.push(error);
        this.unfinished.add(group.contextGraphId);
      }
    }
    for (const [key, kept] of keptByLane) {
      if (groups.has(key) || isUnread(key, kept.authorAddress)) continue;
      // The key has come to this node since: the shares are its own now, and none of them stays out.
      if (own.has(kept.authorAddress)) await listedArrivals.delete(kept);
      else if (kept.endedAt === null) await listedArrivals.put({ ...kept, heads: {}, endedAt: this.input.now });
      else if (kept.endedAt < this.input.now - Math.max(KEPT_WITHOUT_A_LIST_MS, this.input.ttlMs)) await listedArrivals.delete(kept);
    }
    return lanes;
  }

  private read(appliedHead: AppliedCatalogHeadSnapshotV1): Promise<AppliedList> {
    return readRfc64AppliedCatalogV1({ controlObjects: this.persistence.controlObjects, appliedHead });
  }

  /**
   * Lists of public graphs, for the root of the graph. Undefined while the graph's policy is not known here, as after a
   * start. Asked for by the graph and not by the list's scope: the registration of a graph starts a new scope, and the
   * list from before stays applied beside the new one.
   */
  private takesPart(scope: Readonly<AuthorCatalogScopeV1>): boolean | undefined {
    if (scope.subGraphName !== null) return false;
    const accepted = this.node.rfc64PublicCatalogServiceV1?.acceptedPolicySnapshot(scope.networkId, scope.contextGraphId);
    return accepted ? accepted.policy.accessPolicy === 0 : undefined;
  }

  /** A row that is new on the list has an entry from now on, and one that has left it has none. */
  private async refresh(lane: Lane): Promise<void> {
    const { listedArrivals } = this.persistence;
    const { contextGraphId, authorAddress, entries } = lane.kept;
    const copies = await this.copies(lane);
    const before = new Map(entries.map(entry => [listedArrivalKeyV1(entry.kaUal, entry.sealDigest), entry]));
    const next: ListedArrivalV1[] = [...copies].map(([key, { kaUal, row: { sealDigest } }]) => before.get(key) ?? {
      kaUal, sealDigest, state: 'here', arrivedAt: listedArrivals.notedArrival(contextGraphId, kaUal, sealDigest) ?? this.input.now,
    });
    lane.kept = {
      contextGraphId, authorAddress, endedAt: null, entries: next,
      heads: Object.fromEntries(lane.heads.map(head => [head.catalogScopeDigest, head.currentCatalogHeadDigest])),
    };
    await listedArrivals.put(lane.kept);
    for (const [key, entry] of before) if (!copies.has(key)) this.remembered.failed.delete(nameOf(contextGraphId, entry));
    this.remembered.compared.delete(laneKey(contextGraphId, authorAddress));
  }

  private async copies(lane: Lane): Promise<ReadonlyMap<string, ListedCopy>> {
    if (lane.copies !== undefined) return lane.copies;
    const copies = new Map<string, ListedCopy>();
    for (const head of lane.heads) {
      const { scope, readRows } = await this.read(head);
      for (const row of await readRows()) {
        await this.turn();
        const kaUal = unpackDeterministicRootlessKnowledgeAssetId(scope.networkId, BigInt(row.kaId)).ual as CanonicalDeterministicUalV1;
        copies.set(listedArrivalKeyV1(kaUal, row.sealDigest), { scope, row, kaUal });
      }
    }
    return lane.copies = copies;
  }

  /**
   * A row that waited for a publish has an entry as soon as a round sees its list, but its share arrives only when it is
   * written: its time counts from then.
   */
  private async countFromTheWrite(lane: Lane): Promise<void> {
    const { listedArrivals } = this.persistence;
    const entries = lane.kept.entries.map((entry) => {
      const written = entry.state === 'here' ? listedArrivals.notedArrival(lane.kept.contextGraphId, entry.kaUal, entry.sealDigest) : undefined;
      return written !== undefined && written > entry.arrivedAt ? { ...entry, arrivedAt: written } : entry;
    });
    if (entries.every((entry, at) => entry === lane.kept.entries[at])) return;
    const kept = { ...lane.kept, entries };
    await listedArrivals.put(kept);
    lane.kept = kept;
  }

  /** Removes what is due in one lane, as far as the round's bound allows. */
  private async expire(lane: Lane): Promise<number> {
    await this.countFromTheWrite(lane);
    const { contextGraphId, authorAddress } = lane.kept;
    const due = await this.due(lane);
    if (due.length === 0) return 0;
    const described = await describedAssetsV1(this.node.store, contextGraphId, due.map(({ kaUal }) => kaUal));
    // On most nodes this is every one of them, and then the list need not be read.
    if (due.every(({ kaUal, state }) => state !== 'leaving' && described.has(kaUal))) {
      this.remembered.compared.add(laneKey(contextGraphId, authorAddress));
      return 0;
    }
    const copies = await this.copies(lane);
    const states = new Map<string, ListedArrivalV1['state']>();
    let isWhole = true;
    const chosen: Array<{ readonly entry: ListedArrivalV1; readonly key: string; readonly copy: ListedCopy }> = [];
    for (const entry of due) {
      const key = listedArrivalKeyV1(entry.kaUal, entry.sealDigest);
      const copy = copies.get(key);
      if (copy === undefined) continue;
      if (!this.takesPart(copy.scope)) {
        isWhole = false;
        this.unfinished.add(contextGraphId);
        continue;
      }
      if (described.has(entry.kaUal)) {
        if (entry.state === 'leaving') states.set(key, 'here');
      } else if (this.budget <= 0) {
        isWhole = false;
        this.moreWaiting = true;
        this.unfinished.add(contextGraphId);
      } else {
        this.budget -= 1;
        chosen.push({ entry, key, copy });
        if (entry.state === 'here') states.set(key, 'leaving');
      }
    }
    await this.write(lane, states);

    let removed = 0;
    let mayComeBack = false;
    let failure: { readonly error: unknown } | undefined;
    for (const [index, { entry, key, copy }] of chosen.entries()) {
      await this.turn();
      try {
        const outcome = await this.remove(copy, authorAddress);
        this.remembered.failed.delete(nameOf(contextGraphId, entry));
        if (outcome === 'removed') removed += 1;
        // A list that is being applied may have taken the copy out just now, and puts it back if it is refused.
        if (outcome === 'nothing') mayComeBack = true;
        if (outcome === 'removed' || outcome === 'nothing') states.set(key, 'expired');
        else {
          if (entry.state !== 'expired') states.set(key, 'here');
          if (outcome === 'not-listed') this.remembered.askAgainAt.set(nameOf(contextGraphId, entry), this.input.now + ASK_AGAIN_MS);
        }
      } catch (error) {
        // Its mark stays, and the next round asks again. The store may be busy, so the rest waits as well, without a mark.
        // Last among those that failed, so that one that always fails does not keep the others from their turn.
        this.remembered.failed.delete(nameOf(contextGraphId, entry));
        this.remembered.failed.add(nameOf(contextGraphId, entry));
        for (const rest of chosen.slice(index + 1)) states.set(rest.key, rest.entry.state);
        failure = { error };
        break;
      }
    }
    await this.write(lane, states);
    if (mayComeBack) this.remembered.compared.delete(laneKey(contextGraphId, authorAddress));
    if (failure !== undefined) throw failure.error;
    if (isWhole && !mayComeBack) this.remembered.compared.add(laneKey(contextGraphId, authorAddress));
    return removed;
  }

  /**
   * The entries whose time is over. An asset whose share this round has removed
   * is due as well, unless its row is a share that the author finished later.
   * An expired one is due again if its content is back, which a list that was
   * taken back can have done.
   */
  private async due(lane: Lane): Promise<ListedArrivalV1[]> {
    const { contextGraphId, authorAddress, entries } = lane.kept;
    const cutoff = this.input.now - this.input.ttlMs;
    const { askAgainAt, compared, failed } = this.remembered;
    const gone = this.remembered.gone.get(contextGraphId);
    const due: ListedArrivalV1[] = [];
    for (const entry of entries) {
      if (entry.state === 'expired') continue;
      if (askAgainAt.has(nameOf(contextGraphId, entry))) continue;
      if (entry.state === 'leaving' || entry.arrivedAt < cutoff
        || (gone?.has(entry.kaUal) && await this.finishedBefore(lane, entry, cutoff))) due.push(entry);
    }
    if (!compared.has(laneKey(contextGraphId, authorAddress))) {
      const expired = entries.filter(({ state }) => state === 'expired');
      if (expired.length > 0) due.push(...await this.withContent(contextGraphId, expired, await this.copies(lane)));
      if (due.length === 0) compared.add(laneKey(contextGraphId, authorAddress));
    }
    const turns = new Map([...failed].map((name, at) => [name, at + 1]));
    const turnOf = (entry: ListedArrivalV1) => turns.get(nameOf(contextGraphId, entry)) ?? 0;
    return due.sort((a, b) => turnOf(a) - turnOf(b) || a.arrivedAt - b.arrivedAt);
  }

  private async finishedBefore(lane: Lane, entry: ListedArrivalV1, cutoff: number): Promise<boolean> {
    await this.turn();
    const copy = (await this.copies(lane)).get(listedArrivalKeyV1(entry.kaUal, entry.sealDigest));
    const bundle = copy && await this.persistence.kaBundles.readKaBundleByDigest(copy.row.transfer.blobDigest);
    if (!bundle) return false;
    const seal = parseCanonicalGraphScopedAuthorSealV1(new TextDecoder().decode(decodeOpaqueKaBundleV1(bundle).sealBytes));
    return Date.parse(seal.assertionFinalizedAt) < cutoff;
  }

  private async withContent(
    contextGraphId: string, entries: readonly ListedArrivalV1[], copies: ReadonlyMap<string, ListedCopy>,
  ): Promise<ListedArrivalV1[]> {
    const listed = entries.flatMap((entry) => {
      const copy = copies.get(listedArrivalKeyV1(entry.kaUal, entry.sealDigest));
      return copy === undefined ? [] : [{ entry, graph: sharedGraphOf(copy) }];
    });
    const found = await graphsWithContentV1(this.node.store, listed.map(({ graph }) => graph));
    return listed.filter(({ graph }) => found.has(graph)).map(({ entry }) => entry);
  }

  /** Decided and carried out under the lock that every share, every list and the rest of the clean-up take. */
  private remove(copy: ListedCopy, authorAddress: EvmAddressV1): Promise<'removed' | 'nothing' | 'in-use' | 'not-listed'> {
    const { store, publisher } = this.node;
    const { scope, scope: { contextGraphId }, row, kaUal } = copy;
    const node = { store, publisher, hasOpenPublish: (ual: string) => hasOpenPublish(this.input.agent, ual) };
    // A publish that has begun or ended in between counts as well: it may have sent a transaction that needs the content.
    return withKeyedLocks(this.input.writeLocks, [swmKaWriteLockKey(contextGraphId, undefined, kaUal)], () => runningPublishes(this.input.agent).watch(kaUal, async (hasRun) => {
      if (await listedShareIsInUseV1(node, contextGraphId, authorAddress, { ...row, kaUal })) return 'in-use';
      const hadContent = await store.hasGraph(sharedGraphOf(copy));
      if (!await removeListedContentV1(store, scope, row, () => !hasRun())) return hasRun() ? 'in-use' : 'not-listed';
      return hadContent ? 'removed' : 'nothing';
    }));
  }

  private async write(lane: Lane, states: ReadonlyMap<string, ListedArrivalV1['state']>): Promise<void> {
    let changed = false;
    const entries = lane.kept.entries.map((entry) => {
      const state = states.get(listedArrivalKeyV1(entry.kaUal, entry.sealDigest)) ?? entry.state;
      if (state === entry.state) return entry;
      changed = true;
      return { ...entry, state };
    });
    if (!changed) return;
    const kept = { ...lane.kept, entries };
    await this.persistence.listedArrivals.put(kept);
    lane.kept = kept;
  }
}

const sharedGraphOf = ({ scope, row }: ListedCopy): string => deriveRfc64PublicSwmGraphV1(scope.contextGraphId, row.kaId);
const headKey = ({ catalogScopeDigest, currentCatalogHeadDigest }: AppliedCatalogHeadSnapshotV1): string => `${catalogScopeDigest}\n${currentCatalogHeadDigest}`;
const nameOf = (contextGraphId: string, { kaUal, sealDigest }: ListedArrivalV1): string => `${contextGraphId}\n${listedArrivalKeyV1(kaUal, sealDigest)}`;
const laneKey = (contextGraphId: string, authorAddress: string): string => `${contextGraphId}\n${authorAddress}`;
