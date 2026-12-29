import type {
  ContextGraphSub,
  ContextGraphSubInput,
  ContextGraphSubscriptionRecord,
  ContextGraphSubscriptionStore,
  ContextGraphSyncMode,
} from './dkg-agent-types.js';
import { createAbortError } from './bounded-operation.js';
import type { JoinRequestOrigin } from './requester-join-state-record.js';
import { projectDormantContextGraphIdentities } from './context-graph-dormant-identity.js';
import { isCanonicalAuthoritativeContextGraphId } from './context-graph-binding-state.js';
import { normalizeContextGraphNameHash, verifyContextGraphNameCandidate } from './context-graph-name-candidate.js';

/** Retained identity alone grants neither member admission nor Core custody. */
export function isAdmittedContextGraphSubscription(
  subscription: Pick<ContextGraphSub, 'subscribed' | 'coreHosted'> | undefined,
): boolean {
  return subscription?.subscribed === true || subscription?.coreHosted === true;
}

/** Bulk recovery removes member backlog, never independent saved Core intent. */
export function contextGraphSubscriptionClearTargets(
  subscriptions: ReadonlyMap<string, Pick<ContextGraphSub, 'coreHosted'>>,
  persisted: readonly ContextGraphSubscriptionRecord[],
  systemIds: ReadonlySet<string>,
): { activeUserIds: string[]; persistedUserIds: string[] } {
  const savedHosting = new Set(persisted.filter(row => row.coreHosted === true).map(row => row.id));
  const clearable = (id: string, hosted: boolean | undefined) =>
    !systemIds.has(id) && !savedHosting.has(id) && hosted !== true;
  return {
    activeUserIds: [...subscriptions].filter(([id, row]) => clearable(id, row.coreHosted)).map(([id]) => id),
    persistedUserIds: persisted.filter(row => clearable(row.id, row.coreHosted)).map(row => row.id),
  };
}

export function normalizeContextGraphSubscriptionTransition(
  previous: ContextGraphSub | undefined,
  next: ContextGraphSubInput,
): ContextGraphSub {
  return {
    ...next,
    syncMode: next.syncMode ?? previous?.syncMode ?? 'always-on',
  };
}

/**
 * Whether a stored row and the row about to replace it say the same thing.
 *
 * The live map holds one object per row, and work in flight keeps the object
 * it started under to learn that the row changed. A write that changes nothing
 * (a client repeating its subscribe, a readiness result equal to the stored
 * one) must therefore keep that object: it is not a new version of the row.
 * A field that is absent and one that is `undefined` are the same row.
 */
export function contextGraphSubscriptionRowsEqual(
  stored: ContextGraphSub,
  next: ContextGraphSub,
): boolean {
  const left = stored as unknown as Record<string, unknown>;
  const right = next as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    const a = left[key];
    const b = right[key];
    if (Object.is(a, b)) continue;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length
      || a.some((value, index) => !Object.is(value, b[index]))) return false;
  }
  return true;
}

/**
 * The rows of one subscription: the row a subscribe installed and every row
 * stored over it since. Deleting the subscription ends the line, so a row
 * installed afterwards under the same id is not in it, whatever its fields
 * and although the graph's binding generation starts from zero again.
 */
const subscriptionLines = new WeakMap<ContextGraphSub, ContextGraphSub>();

/** Record that `next` was stored over `previous` as the same subscription's row. */
export function continueContextGraphSubscriptionLine(
  previous: ContextGraphSub,
  next: ContextGraphSub,
): void {
  subscriptionLines.set(next, subscriptionLines.get(previous) ?? previous);
}

/** Whether `current` is `captured` or a row stored over it, with no deletion of the subscription in between. */
export function isContextGraphSubscriptionStoredAgain(
  captured: ContextGraphSub | undefined,
  current: ContextGraphSub | undefined,
): boolean {
  if (captured === undefined || current === undefined) return false;
  return (subscriptionLines.get(captured) ?? captured) === (subscriptionLines.get(current) ?? current);
}

/**
 * Whether a row that was stored again still gives graph-scoped sync work the
 * premises it started under: the same admission (a first hosting may have been
 * added), lifetime, chain binding and metadata state. Readiness bookkeeping (`synced`, `sharedMemorySynced`), the
 * reconcile watermark and descriptive fields may differ: a store of verified
 * chain data reads none of them. A row that appeared or went away is never
 * the same premises. Whether the row was stored again at all, rather than
 * installed by a new subscribe after a deletion, is a separate question:
 * {@link isContextGraphSubscriptionStoredAgain}.
 */
export function contextGraphSubscriptionSyncPremisesEqual(
  captured: ContextGraphSub | undefined,
  current: ContextGraphSub | undefined,
): boolean {
  if (captured === undefined || current === undefined) return false;
  return contextGraphSubscriptionAdmissionPremisesHold(captured, current)
    // `metaSynced === false` and an absent value are read differently.
    && captured.metaSynced === current.metaSynced
    && (captured.pendingMeta === true) === (current.pendingMeta === true);
}

/** A Core starts to host a graph it already subscribes to: the subscription goes on, nothing is taken from it. */
export function addsHostingToSubscription(
  previous: Pick<ContextGraphSub, 'subscribed' | 'coreHosted'>,
  next: Pick<ContextGraphSub, 'subscribed' | 'coreHosted'>,
): boolean {
  return previous.subscribed === true && next.subscribed === true
    && previous.coreHosted !== true && next.coreHosted === true;
}

/** The admission premises of work in flight: they hold when a first hosting was added, not when it was lost. */
export function contextGraphSubscriptionAdmissionPremisesHold(
  captured: ContextGraphSub | undefined,
  current: ContextGraphSub | undefined,
): boolean {
  if (captured === undefined || current === undefined) return false;
  return contextGraphSubscriptionAdmissionPremisesEqual(captured,
    addsHostingToSubscription(captured, current) ? { ...current, coreHosted: captured.coreHosted } : current);
}

/** Admission and chain binding, before metadata readiness has been established. */
export function contextGraphSubscriptionAdmissionPremisesEqual(
  captured: ContextGraphSub | undefined,
  current: ContextGraphSub | undefined,
): boolean {
  if (captured === undefined || current === undefined) return false;
  return captured.subscribed === current.subscribed
    && (captured.coreHosted === true) === (current.coreHosted === true)
    && captured.syncMode === current.syncMode
    && captured.onChainId === current.onChainId
    && captured.onChainHash === current.onChainHash;
}

/**
 * An inactive next state retains identity, including explicit unsubscribe.
 * A missing hash may be enriched; numeric/known-hash changes do not retain it.
 */
export function retainsInactiveContextGraphBinding(
  previous: ContextGraphSub | undefined,
  next: ContextGraphSub,
): boolean {
  return next.subscribed !== true
    && next.coreHosted !== true
    && (previous === undefined || (
      previous.onChainId === next.onChainId
      && (previous.onChainHash === undefined || previous.onChainHash === next.onChainHash)
    ));
}

/** Hosting a copy under its name does not transfer an existing subscription. */
export function coexistingMember(
  destination: Pick<ContextGraphSubscriptionRecord, 'coreHosted' | 'subscribed'>,
  predecessor: Pick<ContextGraphSubscriptionRecord, 'subscribed'>,
): boolean {
  return destination.coreHosted === true && !destination.subscribed && predecessor.subscribed;
}

/** Identity-only writes cannot retire already admitted wire custody. */
export function mayAdoptContextGraphWireSubscription(
  next: ContextGraphSubInput,
  wire: ContextGraphSub,
): boolean {
  return next.subscribed === true || next.coreHosted === true
    || (wire.subscribed !== true && wire.coreHosted !== true);
}

/** One projection owns verified wire adoption for both ordinary writes and activation. */
export function projectContextGraphWireAdoption(
  next: ContextGraphSubInput, wire: ContextGraphSub | undefined,
  localWireId: string, explicitNextWireId: string | undefined,
): { adopts: boolean; next: ContextGraphSubInput } {
  const adopts = wire !== undefined && mayAdoptContextGraphWireSubscription(next, wire)
    && (explicitNextWireId === undefined || explicitNextWireId === localWireId)
    && (next.onChainId === undefined || wire.onChainId === undefined || next.onChainId === wire.onChainId);
  return { adopts, next: {
    ...next,
    ...(adopts && next.onChainId === undefined ? { onChainId: wire.onChainId } : {}),
    ...(adopts && next.onChainHash === undefined ? { onChainHash: localWireId } : {}),
    ...(adopts && wire.coreHosted === true ? { coreHosted: true } : {}),
  } };
}

export function resolveContextGraphSyncMode(input: {
  existing?: Pick<ContextGraphSub, 'subscribed' | 'syncMode'>;
  requested?: ContextGraphSyncMode;
  hasDormantDurableIntent: boolean;
}): ContextGraphSyncMode {
  if (
    input.hasDormantDurableIntent
    || (input.existing?.subscribed === true && input.existing.syncMode === 'always-on')
  ) {
    return 'always-on';
  }
  return input.requested ?? input.existing?.syncMode ?? 'always-on';
}

/** The user left the graph before the approval of a request the node sent by itself was stored. */
export class JoinApprovalWithdrawnError extends Error {
  constructor(contextGraphId: string) {
    super(`Context graph "${contextGraphId}" was left before its join approval was stored`);
    this.name = 'JoinApprovalWithdrawnError';
  }
}

/** How one approved join subscribes its graph, from the decision until the graph is subscribed. */
export interface ApprovedJoinSubscription {
  /** The mode the approval was decided with, and which it stores. */
  readonly syncMode: ContextGraphSyncMode;
  /** The mode as of now; `withdrawn` once nobody waits for the graph any more. */
  current(): ContextGraphSyncMode | 'withdrawn';
  /** Throws once the user has chosen otherwise than `syncMode`, which the approval must not outlast. */
  assertKept(): void;
}

/**
 * How the approval of a request subscribes its graph, by who sent it:
 * - `manual`: for good, because the user asked for the join.
 * - `automatic`: as `readSubscription` has it at the time, because the request
 *   is for that subscription. Without one there is nothing to approve any more
 *   (`withdrawn`).
 * - `manual-retry`: for good as well, unless the user has left the graph since.
 *   A subscription does not tell: an on-demand one ends with a restart too, and
 *   the node can have started one by itself after they left. So only this one
 *   needs `readHasLeft`, which may ask the store; what it returns is asked again
 *   at any later moment. Where it does not know, which is so for a request of an
 *   earlier version, the subscription has to do.
 * The user may leave the graph, or subscribe it another way, while the approval
 * is applied.
 */
export async function approvedJoinSubscription(
  contextGraphId: string,
  origin: JoinRequestOrigin,
  readSubscription: () => Pick<ContextGraphSub, 'subscribed' | 'syncMode'> | undefined,
  readHasLeft: () => Promise<() => boolean | undefined>,
): Promise<ApprovedJoinSubscription | 'withdrawn'> {
  const hasLeft = origin === 'manual-retry' ? await readHasLeft() : undefined;
  const current = (): ContextGraphSyncMode | 'withdrawn' => {
    if (origin === 'manual') return 'always-on';
    const subscription = readSubscription();
    const isSubscribed = subscription?.subscribed === true;
    if (hasLeft !== undefined) return hasLeft() ?? !isSubscribed ? 'withdrawn' : 'always-on';
    return isSubscribed ? subscription.syncMode ?? 'always-on' : 'withdrawn';
  };
  const syncMode = current();
  if (syncMode === 'withdrawn') return 'withdrawn';
  return {
    syncMode,
    current,
    assertKept: () => {
      const now = current();
      if (now === 'withdrawn') throw new JoinApprovalWithdrawnError(contextGraphId);
      if (now !== syncMode) {
        throw createAbortError(new Error(`Context graph "${contextGraphId}" changed its sync mode before join persistence`));
      }
    },
  };
}

export type ContextGraphSubscriptionPersistenceProjection =
  | { action: 'skip'; persistMemberIntent: false }
  | { action: 'delete'; persistMemberIntent: true }
  | {
    action: 'save';
    persistMemberIntent: boolean;
    record: ContextGraphSubscriptionRecord;
  };

/** Preserve non-coalescing queued intent without lending it a different binding. */
export function isContextGraphSubscriptionPersistenceTargetCurrent(
  captured: ContextGraphSub | undefined,
  input: { contextGraphId: string; subscription: ContextGraphSub | undefined; syncScoped: boolean },
  current: ContextGraphSub | undefined,
  state: {
    revision: number | undefined;
    pendingRevisions: ReadonlySet<number> | undefined;
    syncScoped: boolean;
  },
): boolean {
  const snapshot = input.subscription;
  if (snapshot?.onChainId !== current?.onChainId) return false;
  if (snapshot?.onChainHash !== current?.onChainHash) {
    const previousHash = normalizeContextGraphNameHash(snapshot?.onChainHash);
    const currentHash = normalizeContextGraphNameHash(current?.onChainHash);
    const sameCommitment = previousHash !== null && previousHash === currentHash;
    // Only an already owned numeric slot may learn its missing commitment.
    // Verify the literal local name, including a user-chosen wire-shaped name.
    const verifiedEnrichment = snapshot?.onChainHash === undefined
      && isCanonicalAuthoritativeContextGraphId(snapshot?.onChainId)
      && currentHash !== null
      && verifyContextGraphNameCandidate(input.contextGraphId, currentHash) === input.contextGraphId;
    if (!sameCommitment && !verifiedEnrichment) return false;
  }
  // A genuine queued successor owns the later durable intent. Both snapshots
  // execute in order; a failed successor must not erase the older success.
  const revision = state.revision;
  if (current !== undefined && revision !== undefined
    && [...(state.pendingRevisions ?? [])].some((pending) => pending > revision)) return true;
  if (current === captured) return true;
  // An on-demand subscription stores nothing, so the end of the one before it is still owed to the store.
  if (snapshot !== undefined && !isAdmittedContextGraphSubscription(snapshot)
    && current?.subscribed === true && current.coreHosted !== true && current.syncMode === 'on-demand') return true;
  if (!snapshot || !current || state.syncScoped !== input.syncScoped
    || isAdmittedContextGraphSubscription(snapshot)
    || isAdmittedContextGraphSubscription(current)) return false;
  // Inactive metadata/readiness owns no replacement durable intent. Keep
  // membership, custody, mode and scope ownership; retain the queued snapshot.
  return snapshot.syncMode === current.syncMode
    && snapshot.subscribed === current.subscribed && snapshot.coreHosted === current.coreHosted;
}

/**
 * Canonical durable projection for live Context Graph subscription state.
 *
 * On-demand member intent remains process-local. A Core hosting obligation is
 * independently durable and therefore projects to a host-only row. Always-on
 * member intent projects the complete live readiness state.
 */
export function projectContextGraphSubscriptionPersistence(input: {
  contextGraphId: string;
  subscription: ContextGraphSub | undefined;
  syncScoped: boolean;
  /** Readiness/enrichment owns no removal of saved inactive member intent. */
  preserveInactiveIntent?: boolean;
}): ContextGraphSubscriptionPersistenceProjection {
  const sub = input.subscription;
  if (sub?.syncMode === 'on-demand' && sub.coreHosted !== true) {
    return { action: 'skip', persistMemberIntent: false };
  }
  if (!sub?.subscribed && !sub?.coreHosted) {
    return input.preserveInactiveIntent === true
      ? { action: 'skip', persistMemberIntent: false }
      : { action: 'delete', persistMemberIntent: true };
  }

  const persistMemberIntent = sub.syncMode !== 'on-demand';
  return {
    action: 'save',
    persistMemberIntent,
    record: projectContextGraphSubscriptionRecord(input.contextGraphId, sub, {
      persistMemberIntent, syncScoped: input.syncScoped,
    }),
  };
}

/**
 * What a join approval stores of the subscription it makes: the row, or null
 * when it leaves the store alone. The canonical projection decides, for a graph
 * in sync scope: always-on is stored whole, on-demand only as a Core's hosting
 * obligation, if there is one, because a stored member is restored as always-on.
 * An approval subscribes, so it deletes no row.
 *
 * Hosting that only the saved row knows of is added when the row is written
 * (`readPreservedContextGraphCoreHosting`), in that write's lane.
 */
export function projectJoinApprovalSubscriptionRecord(
  contextGraphId: string,
  subscription: ContextGraphSub,
): ContextGraphSubscriptionRecord | null {
  const projection = projectContextGraphSubscriptionPersistence({
    contextGraphId, subscription: { ...subscription, subscribed: true }, syncScoped: true,
  });
  return projection.action === 'save' ? projection.record : null;
}

/** One field projection; callers own which member intent is durable. */
function projectContextGraphSubscriptionRecord(
  contextGraphId: string,
  sub: ContextGraphSub,
  { persistMemberIntent, syncScoped }: { persistMemberIntent: boolean; syncScoped: boolean },
): ContextGraphSubscriptionRecord {
  return {
    id: contextGraphId,
    name: sub.name,
    subscribed: persistMemberIntent && sub.subscribed,
    synced: persistMemberIntent && sub.synced,
    sharedMemorySynced: persistMemberIntent ? sub.sharedMemorySynced : false,
    metaSynced: persistMemberIntent ? sub.metaSynced : false,
    onChainId: sub.onChainId,
    onChainHash: sub.onChainHash,
    lastReconciledOrdinal: sub.lastReconciledOrdinal,
    coreHosted: sub.coreHosted,
    syncScoped: persistMemberIntent && syncScoped,
  };
}

/** Only the independent hosting bit crosses a matching durable identity. */
export function preserveSavedContextGraphCoreHosting(
  record: ContextGraphSubscriptionRecord,
  previous: ContextGraphSubscriptionRecord | null,
): ContextGraphSubscriptionRecord {
  if (record.coreHosted === true || previous?.coreHosted !== true) return record;
  const current = projectDormantContextGraphIdentities([record]).get(record.id);
  const saved = projectDormantContextGraphIdentities([previous]).get(previous.id);
  if (
    current === undefined || saved === undefined
    || current.onChainId !== saved.onChainId || current.onChainHash !== saved.onChainHash
    || (previous.id !== record.id && previous.id.toLowerCase() !== current.onChainHash)
  ) return record;
  return { ...record, coreHosted: true };
}

/** Must run inside the caller's existing serialized store-write lane. */
export async function readPreservedContextGraphCoreHosting(
  store: ContextGraphSubscriptionStore,
  record: ContextGraphSubscriptionRecord,
  previous?: ContextGraphSubscriptionRecord | null,
): Promise<ContextGraphSubscriptionRecord> {
  if (record.coreHosted === true) return record;
  const identity = projectDormantContextGraphIdentities([record]).get(record.id);
  if (identity?.onChainHash === undefined) return record;
  const nameHash = identity.onChainHash;
  let rows: ContextGraphSubscriptionRecord[] | undefined;
  if (previous === undefined) {
    if (store.load) previous = await store.load(record.id);
    else {
      rows = await store.loadAll();
      const matches = rows.filter((row) => row.id === record.id);
      previous = matches.length === 1 ? matches[0] : null;
    }
  }
  const saved = preserveSavedContextGraphCoreHosting(record, previous);
  if (saved.coreHosted === true || nameHash === record.id.toLowerCase()) return saved;
  rows ??= await store.loadAll();
  const wireRows = rows.filter((row) => typeof row?.id === 'string' && row.id.toLowerCase() === nameHash);
  // Alias cleanup groups every case variant. None may assert a foreign slot
  // or a malformed/literal-hash commitment before hosting is transferred.
  if (wireRows.some((row) => {
    const wire = projectDormantContextGraphIdentities([row]).get(row.id);
    return wire === undefined || wire.onChainId !== identity.onChainId || wire.onChainHash !== nameHash;
  })) return saved;
  return wireRows.reduce(preserveSavedContextGraphCoreHosting, saved);
}

export async function projectContextGraphSubscriptionPersistenceWithSavedHosting(
  input: Parameters<typeof projectContextGraphSubscriptionPersistence>[0],
  store: ContextGraphSubscriptionStore,
  preserveDormantHosting = true,
): Promise<ContextGraphSubscriptionPersistenceProjection> {
  const projection = projectContextGraphSubscriptionPersistence(input);
  if (!preserveDormantHosting || !input.subscription || projection.action === 'skip') return projection;
  const hosted = projectContextGraphSubscriptionPersistence({
    ...input, subscription: { ...input.subscription, coreHosted: true },
  });
  if (hosted.action !== 'save') return projection;
  const record = await readPreservedContextGraphCoreHosting(store, {
    ...hosted.record, coreHosted: input.subscription.coreHosted,
  });
  return record.coreHosted === true ? { ...hosted, record } : projection;
}

/** Readiness is transient; these fields identify the persisted membership intent. */
export function sameSubscriptionIntent(left: ContextGraphSubscriptionRecord, right: ContextGraphSubscriptionRecord): boolean {
  return left.id === right.id && left.subscribed === right.subscribed
    && (left.coreHosted === true) === (right.coreHosted === true) && left.syncScoped === right.syncScoped;
}
export function sameDurableSubscriptionIntent(left: ContextGraphSubscriptionRecord, right: ContextGraphSubscriptionRecord): boolean {
  return sameSubscriptionIntent(left, right) && left.onChainId === right.onChainId && left.onChainHash === right.onChainHash;
}
