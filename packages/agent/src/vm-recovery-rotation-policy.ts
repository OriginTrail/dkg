import { createHash } from 'node:crypto';
import { rememberBounded } from './bounded-map.js';
import { VmRecoveryOneByOne } from './vm-recovery-member-batch.js';
import type { OrdinalRecoveryTarget } from './chain-reconciler.js';
import { forgetDepartedPeers } from './internal/vm-recovery-asked-peers.js';
import { VmRecoveryNewAssets } from './internal/vm-recovery-new-assets.js';
import { VmRecoveryPeerAgents } from './internal/vm-recovery-peer-agents.js';
import { VmRecoveryMissingAssets } from './vm-recovery-missing-assets.js';
import type { StoreMutation } from './internal/store-mutation.js';

export interface VmRecoveryRotationTarget extends OrdinalRecoveryTarget {
  readonly localCgId: string;
  readonly onChainCgId: string;
}

/**
 * While the curator is unknown, the pause between two rounds grows threefold, up to twice the ordinary
 * maximum: an asset asked for too early comes soon, and one that no peer has is asked for about as often in
 * its first hour as with one round per ordinary maximum (with ten minutes: six rounds, or seven when the
 * spread shortens the pauses, against six). After that hour it is asked for in turns, but only once a peer
 * has clearly answered that it does not have the asset; without such an answer these pauses go on.
 */
const UNCONFIRMED_PAUSE_GROWTH = 3;
const UNCONFIRMED_LONGEST_PAUSE_FACTOR = 2;

export type VmRecoveryTurnDecision = 'settle' | 'retain-for-stream-retry' | 'retain-for-next-pass' | 'goes-alone-next';
interface MutableRotationRecord {
  localCgId: string;
  onChainCgId: string;
  ordinal: number;
  fingerprint: string;
  phase: 'collecting' | 'backoff';
  /** Retry suppression is distinct from authenticated clean-absence proof. */
  backoffKind?: 'clean-absence' | 'incomplete-cycle';
  candidatePeerIds: Set<string>;
  /** Peers physically attempted during the current proof cycle. */
  attemptedPeerIds: Set<string>;
  cleanAbsentPeerIds: Set<string>;
  /**
   * A process-local curator lookup completed (or its bounded cached roster was
   * reused). This is not cryptographic or network-wide completeness evidence;
   * observed roster changes invalidate the cycle and backoff is time-bounded.
   */
  curatorRosterConfirmed: boolean;
  /** Monotonic bound after which a partial clean-absence proof restarts. */
  collectionDeadlineAt: number;
  /**
   * Cursor only; every physical attempt advances it, regardless of outcome. A
   * private graph's curator that keeps its turn clears it, so the rotation
   * starts again at the curators.
   */
  lastAttemptedPeerId?: string;
  /**
   * Peers whose last attempt for this target ended without a verdict on their
   * data and left the target its turn at them (a busy answer, a broken
   * stream, a private graph's curator interrupted mid-transfer). Never
   * read as attempted, present or absent; it orders candidates and stops the
   * curator from keeping its turn twice in a row.
   */
  streamSetbackPeerIds?: Set<string>;
  /** Asked for in turns: only the peers that this pass asks are left. */
  inTurns?: true;
  failures: number;
  /** In `backoff` the end of the suppression, in `collecting` the end of a pause; 0 when neither runs. */
  nextRetryAt: number;
  /** A pause began and `takeUnconfirmedPause` has not looked at it yet. */
  pauseIsNew?: boolean;
}

type ReadonlyRotationField<T> = T extends Set<infer Value> ? ReadonlySet<Value> : T;
/** Captured identity is stable, while only the policy may mutate fields or peer evidence. */
export type VmReconcileRotationRecord = {
  readonly [Key in keyof MutableRotationRecord]: ReadonlyRotationField<MutableRotationRecord[Key]>;
};

/** Only eligible targets reach transport. Keep the captured record by identity. */
export interface VmRecoveryExecutionEntry {
  readonly target: VmRecoveryRotationTarget;
  readonly record: VmReconcileRotationRecord | undefined;
}

interface RotationOptions {
  closed(): boolean;
  now(): number;
  peerId(): string;
  maxEntries: number;
  maxAdmissionCursors: number;
  maxBackoffMs: number;
  baseBackoffMs: number;
  /** Assets that no peer has are asked for in turns after an hour, and not at the ordinary pace. An author's node is asked first for the author's own. */
  missingInTurns?: { agentsOnPeer(peerId: string, signal: AbortSignal): Promise<readonly string[]> };
}

/** How long the peer that delivered last is asked before a private graph's curators. */
const DELIVERER_FIRST_MS = 120_000;

/** Bounded process-local rotation evidence. Network and chain work remain with the host. */
export class VmRecoveryRotationPolicy {
  private readonly records = new Map<string, MutableRotationRecord>();
  private readonly admissionCursors = new Map<string, number>();
  /**
   * How many pauses of an asset ran to their end while the curator roster was unconfirmed; the next is longer.
   * Kept apart from the record, which goes when the last peer disconnects: a peer whose connection drops often
   * must not be asked at the pace of a new asset each time.
   */
  private readonly unconfirmedPauses = new Map<string, { readonly fingerprint: string; readonly ended: number }>();
  /** The last pause reported for each graph, so that a graph with many missing assets gets one log line for it. */
  private readonly reportedPauses = new Map<string, { readonly rounds: number; readonly endsAt: number }>();
  /** The peer that last delivered an asset of a graph, and since when it is the one. */
  private readonly deliveredBy = new Map<string, Readonly<{ peerId: string; since: number }>>();
  /** Assets that an exchange did not bring, and which of them one for several stopped at. */
  private readonly alone = new Map<string, { readonly last: boolean }>();
  readonly oneByOne = new VmRecoveryOneByOne(() => this.options.now());
  private readonly missing: VmRecoveryMissingAssets | undefined;
  /** Told by the chain's events which assets are new. */
  readonly newAssets: VmRecoveryNewAssets;
  readonly inspection: Pick<ReadonlyMap<string, VmReconcileRotationRecord>, 'size' | 'get' | 'has' | 'values' | 'entries'>;

  constructor(private readonly options: RotationOptions) {
    if (options.missingInTurns) {
      const agents = new VmRecoveryPeerAgents({ now: options.now, closed: options.closed, read: options.missingInTurns.agentsOnPeer });
      this.missing = new VmRecoveryMissingAssets({ now: options.now, agentsOnPeer: (peerId) => agents.of(peerId) });
    }
    this.newAssets = new VmRecoveryNewAssets({ now: options.now, maxEntries: options.maxEntries });
    const records = this.records;
    // A live inspection surface exposes no map mutation operations.
    this.inspection = Object.freeze({
      get size() { return records.size; },
      get: (key: string) => records.get(key), has: (key: string) => records.has(key),
      values: () => records.values(), entries: () => records.entries(),
    });
  }

  /** Snapshot admission before network work; finish once the authoritative roster is known. */
  beginBatch(targets: readonly VmRecoveryRotationTarget[], observedCandidatePeerIds: readonly string[]): {
    readonly firstEligibleOrdinal: number | undefined;
    readonly suppressedRecords: readonly VmReconcileRotationRecord[];
    finish(orderedPeerIds: readonly string[], curatorRosterConfirmed: boolean): readonly VmRecoveryExecutionEntry[];
  } {
    // A new asset is asked for in its own rounds alone, whatever becomes of its record between them (#4550).
    const currentTargets = targets.filter((target) => !this.newAssets.waits(target));
    const waiting = targets.flatMap((target) => this.newAssets.waits(target) ? this.current(target) ?? [] : []);
    if (currentTargets.length === 0) return { firstEligibleOrdinal: undefined, suppressedRecords: waiting, finish: () => [] };
    const localCgId = currentTargets[0]!.localCgId;
    const admissionCursor = (
      this.admissionCursors.get(localCgId) ?? 0
    ) % currentTargets.length;
    const admissionDistance = (index: number) => (
      index - admissionCursor + currentTargets.length
    ) % currentTargets.length;

    // Suppression consults only the already-observed, capped connection view.
    // This is intentionally before curator resolution, dialing, protocol waits,
    // and admission probes. Every target reached this method only after the
    // production ordinal/finalization check proved it still pending locally.
    const now = this.options.now();
    // Both stages use one ownership snapshot and fair admission order. Deferred
    // targets get first claim on expired capacity before an owner can renew it.
    const admissionPlan = currentTargets.map((target, index) => {
      const slotKey = this.slotKey(target);
      const record = this.records.get(slotKey);
      return { target, index, slotKey,
        hasOwnedRecord: record?.fingerprint === this.fingerprint(target) };
    }).sort((left, right) => Number(left.hasOwnedRecord) - Number(right.hasOwnedRecord)
      || admissionDistance(left.index) - admissionDistance(right.index));
    const initiallyOwnedSlotKeys = new Set(admissionPlan
      .filter(entry => entry.hasOwnedRecord).map(entry => entry.slotKey));
    const reservedReplacementSlotKey = admissionPlan.some(entry => !entry.hasOwnedRecord)
      ? this.replacement(localCgId)?.[0]
      : undefined;
    const initialPreparations = admissionPlan
      .map(({ index, target, slotKey }) => {
        const existing = this.records.get(slotKey);
        if (!existing || existing.fingerprint !== this.fingerprint(target)) {
          // The pre-network pass only consults already-earned suppression. A new
          // cycle is installed after curator resolution so its first roster is
          // authoritative-first; a stale fingerprint is invalidated immediately.
          if (existing) this.forgetSlot(slotKey);
          const capacityAvailable = this.canInstall(localCgId);
          return {
            index,
            target,
            prepared: {
              slotKey,
              record: undefined,
              suppressed: this.options.closed() || !capacityAvailable,
            },
          };
        }
        if (slotKey === reservedReplacementSlotKey) {
          // Keep the donor intact, but do not renew it before the waiter reaches
          // post-resolution installation. An earlier lifecycle exit leaves the
          // original record untouched; a successful install replaces it atomically.
          return {
            index,
            target,
            prepared: { slotKey, record: existing, suppressed: true },
          };
        }
        return {
          index,
          target,
          prepared: this.prepareAt(
            target,
            observedCandidatePeerIds,
            now,
            existing.curatorRosterConfirmed,
          ),
        };
      })
      .sort((left, right) => left.index - right.index);
    let finished = false;
    const firstEligibleOrdinal = initialPreparations.find(entry => !entry.prepared.suppressed)?.target.ordinal;
    const suppressedRecords = [...waiting, ...initialPreparations.flatMap(({ prepared }) =>
      prepared.suppressed && prepared.record ? [prepared.record] : [])];
    return { firstEligibleOrdinal, suppressedRecords, finish: (orderedPeerIds, curatorRosterConfirmed) => {
      if (finished) throw new Error('VM recovery batch admission already finished');
      finished = true;
      const preparedEntries = admissionPlan
        .map(({ index, target }) => ({
          index,
          target,
          prepared: this.prepare(
            target,
            orderedPeerIds,
            curatorRosterConfirmed,
          ),
        }))
        .sort((left, right) => left.index - right.index);
      const newlyAdmitted = preparedEntries
        .filter(({ prepared }) => prepared.record
          && !initiallyOwnedSlotKeys.has(prepared.slotKey));
      if (newlyAdmitted.length > 0) {
        const lastAdmitted = newlyAdmitted.reduce((latest, entry) => (
          admissionDistance(entry.index) > admissionDistance(latest.index) ? entry : latest
        ));
        rememberBounded(this.admissionCursors, localCgId,
          (lastAdmitted.index + 1) % currentTargets.length, this.options.maxAdmissionCursors);
      }
      const eligible = preparedEntries
        .map((entry) => {
          const { record } = entry.prepared;
          if (
            record
            && this.records.get(entry.prepared.slotKey) !== record
          ) {
            // A later slot may have replaced an expired record while the batch
            // was prepared. Defer the now-unowned target: elevated transport
            // without retained retry state would violate the pressure bound.
            return {
              ...entry,
              prepared: { slotKey: entry.prepared.slotKey, suppressed: true },
            };
          }
          return entry;
        })
        .filter((entry) => !entry.prepared.suppressed)
        // Installed collecting records get first use of the bounded peer set so
        // overflow cannot consume the one peer they still need to complete. The
        // original target order remains stable within each class.
        .sort((left, right) => {
          const leftInstalled = left.prepared.record
            && this.records.get(left.prepared.slotKey) === left.prepared.record
            ? 1 : 0;
          const rightInstalled = right.prepared.record
            && this.records.get(right.prepared.slotKey) === right.prepared.record
            ? 1 : 0;
          // A fresh asset does not wait for those that are asked for in turns.
          return Number(left.prepared.record?.inTurns ?? false) - Number(right.prepared.record?.inTurns ?? false)
            || this.aloneOrder(left.target) - this.aloneOrder(right.target)
            || Number(this.missing?.isTurnBeside(right.target) ?? false) - Number(this.missing?.isTurnBeside(left.target) ?? false)
            || rightInstalled - leftInstalled || left.index - right.index;
        });
      return eligible.map(({ target, prepared }) => ({ target, record: prepared.record }));
    } };
  }

  /** Only the installed record for this exact target can carry attempt evidence. */
  current(target: VmRecoveryRotationTarget, captured?: VmReconcileRotationRecord): VmReconcileRotationRecord | undefined {
    const record = this.records.get(this.slotKey(target));
    return record && (!captured || captured === record) && record.fingerprint === this.fingerprint(target)
      ? record : undefined;
  }

  forget(target: Pick<VmRecoveryRotationTarget, 'localCgId' | 'onChainCgId' | 'ordinal'>): void { this.forgetSlot(this.slotKey(target)); }

  forgetSlot(key: string): void { this.records.delete(key); this.unconfirmedPauses.delete(key); }

  /** `passStartedAt`: a pass keeps its holder to its end, so what it delivers late starts no new two minutes. */
  noteDelivered(localCgId: string, peerId: string, passStartedAt: number): void {
    const last = this.deliveredBy.get(localCgId);
    const since = last?.peerId === peerId && passStartedAt - last.since < DELIVERER_FIRST_MS
      ? last.since : this.options.now();
    rememberBounded(this.deliveredBy, localCgId, { peerId, since }, this.options.maxAdmissionCursors);
  }

  /**
   * The peers that have a private graph's assets: the one that delivered last, then its curators.
   * After {@link DELIVERER_FIRST_MS} the curators are asked first again, so that one busy moment
   * of a curator does not leave its work with another member.
   */
  privateHolders(localCgId: string, curatorPeerIds: readonly string[] = []): string[] {
    const last = this.deliveredBy.get(localCgId);
    if (last === undefined) return [...curatorPeerIds];
    const first = this.options.now() - last.since < DELIVERER_FIRST_MS;
    return [...new Set(first ? [last.peerId, ...curatorPeerIds] : [...curatorPeerIds, last.peerId])];
  }

  /** A pass over the graph starts: the positions that it leaves out, because it asks nobody for them. */
  resting(localCgId: string, onChainCgId: bigint, connectedPeerIds: readonly string[], candidatePeerIds: readonly string[]): (ordinal: number) => boolean {
    this.missing?.plan(localCgId, connectedPeerIds, candidatePeerIds);
    const slot = { localCgId, onChainCgId: onChainCgId.toString() };
    return (ordinal) => {
      const rests = this.missing?.rests({ ...slot, ordinal }) === true;
      // The record is free for another asset.
      if (rests) this.forget({ ...slot, ordinal });
      return rests;
    };
  }

  /** The same for a pass that asks for new assets only (#4550). */
  restingForNewAssets(localCgId: string, onChainCgId: bigint): (ordinal: number) => boolean {
    return (ordinal) => this.newAssets.rests({ localCgId, onChainCgId: onChainCgId.toString(), ordinal });
  }

  /** An operator starts a pass: the graph's assets count as newly missing. */
  startAgain(localCgId: string): () => boolean {
    this.missing?.forgetGraph(localCgId);
    return () => false;
  }

  /** Whether a busy peer is not asked for the asset again inside the same fetch: it is asked in turns. */
  asksOnce(target: VmRecoveryRotationTarget): boolean { return this.missing?.asksInTurns(target) === true; }

  /** What a peer that was asked for the asset had. `record` is the one that it was asked with. */
  noteAnswer(target: VmRecoveryRotationTarget, peerId: string, disposition: 'found' | 'clean-absent' | 'incomplete', record?: VmReconcileRotationRecord): void {
    if (disposition === 'clean-absent') this.missing?.noteMissing(target, peerId);
    if (disposition === 'found') this.missing?.noteFound(target, peerId, record?.inTurns === true);
  }

  /** This node holds the asset at the position. */
  held(slot: Pick<VmRecoveryRotationTarget, 'localCgId' | 'onChainCgId' | 'ordinal'>): void {
    this.missing?.forget(slot);
    this.newAssets.forget(slot);
    this.alone.delete(this.slotKey(slot));
    this.forget(slot);
  }

  /** The asset is asked for alone until this node holds it; `last`: after the others of its pass. */
  goAlone(target: VmRecoveryRotationTarget, last: boolean): void {
    rememberBounded(this.alone, this.slotKey(target), { last: last || this.aloneOrder(target) > 0 }, this.options.maxEntries);
  }
  goesAlone(target: VmRecoveryRotationTarget, peerId?: string): boolean { return (peerId !== undefined && this.oneByOne.has(target.localCgId, peerId)) || this.alone.has(this.slotKey(target)) || this.current(target)?.inTurns === true; }
  private aloneOrder(target: VmRecoveryRotationTarget): number { return this.alone.get(this.slotKey(target))?.last ? 1 : 0; }
  /** A store write settled that may hold a share or a copy of a resting asset. */
  noteStored(mutation: StoreMutation): void { this.missing?.noteStored(mutation); }

  /** The chain has another version of the asset. */
  wake(ual: string): void { this.missing?.wake(ual); }

  /**
   * The chain's event of an asset. A pass may have met it before that and asked too early: then it starts anew, also
   * when it was asked for in turns. But when some peers were asked for this very version by then, the others come first.
   * The registration of an asset sets off a pass by itself, its update only here.
   */
  noteEvent(kaId: string, updatedTo?: string): void {
    for (const slot of this.newAssets.noteEvent(kaId, updatedTo)) {
      this.missing?.forget(slot);
      const record = this.records.get(this.slotKey(slot));
      const halfway = record?.phase === 'collecting' && record.nextRetryAt === 0;
      if (updatedTo !== undefined || !halfway) this.forgetSlot(this.slotKey(slot));
      if (updatedTo !== undefined) this.newAssets.onDue?.(slot.localCgId);
    }
  }

  /** After a fetch the chain names another version than the one asked for. True when nobody was asked for that one yet. */
  meetsOtherVersion(target: VmRecoveryRotationTarget, named: OrdinalRecoveryTarget): boolean {
    if (target.ual !== named.ual || !this.newAssets.noteOtherVersion(target.kaId, target.merkleRoot, named.merkleRoot)) return false;
    this.wake(target.ual);
    return true;
  }

  forgetGraph(localCgId: string): void {
    this.deliveredBy.delete(localCgId);
    this.missing?.forgetGraph(localCgId);
    this.newAssets.forgetGraph(localCgId);
    this.admissionCursors.delete(localCgId);
    this.reportedPauses.delete(localCgId);
    const prefix = `${localCgId}\0`;
    for (const state of [this.records, this.unconfirmedPauses, this.alone]) {
      for (const key of state.keys()) if (key.startsWith(prefix)) state.delete(key);
    }
  }
  clear(): void {
    for (const state of [this.records, this.admissionCursors, this.deliveredBy, this.unconfirmedPauses, this.reportedPauses, this.alone]) state.clear();
    this.missing?.clear();
    this.newAssets.clear();
  }

  recordAttempt(target: VmRecoveryRotationTarget, peerId: string, capturedRecord: VmReconcileRotationRecord): void {
    const key = this.slotKey(target);
    const record = this.records.get(key);
    if (this.options.closed() || !record || record !== capturedRecord || record.fingerprint !== this.fingerprint(target)) return;
    record.lastAttemptedPeerId = peerId;
    record.attemptedPeerIds.add(peerId);
    this.missing?.noteAsked(target, peerId);
    record.collectionDeadlineAt = this.options.now() + this.options.maxBackoffMs;
    this.touch(key, record);
  }

  slotKey(target: Pick<VmRecoveryRotationTarget, 'localCgId' | 'onChainCgId' | 'ordinal'>): string {
    return `${target.localCgId}\0${target.onChainCgId}\0${target.ordinal}`;
  }

  fingerprint(target: VmRecoveryRotationTarget): string {
    return `${target.ual}\0${target.merkleRoot.toLowerCase()}`;
  }

  membershipMatches(left: ReadonlySet<string>, right: readonly string[]): boolean {
    return left.size === right.length && right.every((peerId) => left.has(peerId));
  }

  private touch(slotKey: string, record: MutableRotationRecord): void {
    if (this.records.get(slotKey) !== record) return;
    this.records.delete(slotKey);
    this.records.set(slotKey, record);
  }

  prepare(target: VmRecoveryRotationTarget, candidatePeerIds: readonly string[], curatorRosterConfirmed = true) {
    return this.prepareAt(target, candidatePeerIds, this.options.now(), curatorRosterConfirmed);
  }

  private prepareAt(target: VmRecoveryRotationTarget, candidatePeerIds: readonly string[], now: number, curatorRosterConfirmed: boolean): {
    slotKey: string;
    record?: VmReconcileRotationRecord;
    suppressed: boolean;
  } {
    const slotKey = this.slotKey(target);
    if (this.options.closed()) return { slotKey, suppressed: true };

    const fingerprint = this.fingerprint(target);
    let record = this.records.get(slotKey);
    // The plan of the pass is the record of an asset that is asked for in turns.
    const planned = this.missing?.plannedPeers(target, candidatePeerIds);
    if (record && (record.fingerprint !== fingerprint || record.inTurns || planned)) {
      this.records.delete(slotKey);
      record = undefined;
    }
    if (planned?.length === 0) return { slotKey, suppressed: true };
    if (
      record?.phase === 'backoff'
      && record.backoffKind === 'clean-absence'
      && (!record.curatorRosterConfirmed || !curatorRosterConfirmed)
    ) {
      // Absence gathered while curator discovery was unavailable must not
      // suppress the next lookup: that lookup may reveal the only holder.
      this.records.delete(slotKey);
      record = undefined;
    }
    if (candidatePeerIds.length === 0) {
      // A transient empty socket view cannot invalidate a completed proof: doing
      // so would redial and refetch every sweep after ordinary disconnects.
      // Partial evidence is different and remains fail-open; drop it so the next
      // non-empty roster starts a genuinely fresh cycle.
      if (record?.phase === 'backoff' && now < record.nextRetryAt) {
        this.touch(slotKey, record);
        return { slotKey, record, suppressed: true };
      }
      this.records.delete(slotKey);
      return { slotKey, suppressed: false };
    }

    if (!record) {
      const nextRecord: MutableRotationRecord = {
        localCgId: target.localCgId,
        onChainCgId: target.onChainCgId,
        ordinal: target.ordinal,
        fingerprint,
        phase: 'collecting',
        candidatePeerIds: new Set(candidatePeerIds),
        attemptedPeerIds: new Set(planned && candidatePeerIds.filter((peerId) => !planned.includes(peerId))),
        ...(planned ? { inTurns: true } : {}),
        cleanAbsentPeerIds: new Set(),
        curatorRosterConfirmed,
        collectionDeadlineAt: now + this.options.maxBackoffMs,
        failures: 0,
        nextRetryAt: 0,
      };
      if (!this.install(slotKey, nextRecord)) {
        // Preserve the pressure bound at cap: an unowned target cannot retain
        // exponential retry state, so running elevated exact transport here
        // would replay it every sweep. Defer until an expired/resolved slot is
        // available; this is process-local scheduling, never absence evidence.
        return { slotKey, suppressed: true };
      }
      return {
        slotKey,
        record: nextRecord,
        suppressed: false,
      };
    }

    const membershipUnchanged = this.membershipMatches(
      record.candidatePeerIds,
      candidatePeerIds,
    );
    const rosterProofUpgraded = !record.curatorRosterConfirmed && curatorRosterConfirmed;
    if (!membershipUnchanged) {
      const priorCycleWasIncomplete = record.backoffKind === 'incomplete-cycle'
        || [...record.attemptedPeerIds]
          .some((peerId) => !record.cleanAbsentPeerIds.has(peerId));
      const previousCandidatePeerIds = record.candidatePeerIds;
      const nextCandidatePeerIds = new Set(candidatePeerIds);
      record.candidatePeerIds = new Set(candidatePeerIds);
      record.curatorRosterConfirmed = curatorRosterConfirmed;
      const removedPeer = [...previousCandidatePeerIds]
        .some((peerId) => !nextCandidatePeerIds.has(peerId));
      const joinedPeer = candidatePeerIds.some((peerId) => !previousCandidatePeerIds.has(peerId));
      if (removedPeer) forgetDepartedPeers(record, nextCandidatePeerIds);
      if (removedPeer && this.newAssets.isNew(target.kaId)) {
        // The others may have a new asset by now, so all of them are asked again.
        record.phase = 'collecting';
        record.backoffKind = undefined;
        record.nextRetryAt = 0;
        record.attemptedPeerIds.clear();
        record.lastAttemptedPeerId = undefined;
        record.collectionDeadlineAt = now
          + this.options.maxBackoffMs;
      } else if (joinedPeer && !rosterProofUpgraded) {
        // Growth preserves valid credits for retained identities, but the
        // newly observed peer is uncredited and immediately breaks backoff.
        // Do not let a publication-window incomplete response compound into
        // multi-minute suppression merely because startup discovers the same
        // recovery roster one peer at a time. Clean-absence history still
        // keeps its exponential damping; only transport/timing uncertainty
        // starts a fresh base-delay epoch when the evidence universe grows.
        // The pause of an unconfirmed roster goes on for the peers already
        // asked: it holds no new peer back, and a joiner makes no round.
        if (record.phase === 'backoff') record.nextRetryAt = 0;
        record.phase = 'collecting';
        record.backoffKind = undefined;
        if (priorCycleWasIncomplete) record.failures = 0;
        record.collectionDeadlineAt = now
          + this.options.maxBackoffMs;
      }
    } else {
      record.curatorRosterConfirmed = curatorRosterConfirmed;
    }
    if (rosterProofUpgraded) {
      // A peer response gathered while curator discovery was unconfirmed is
      // useful transport evidence, not authoritative absence proof. Reprobe
      // the complete now-authoritative roster even when that roster also grew.
      record.phase = 'collecting';
      record.backoffKind = undefined;
      record.nextRetryAt = 0;
      record.attemptedPeerIds.clear();
      record.cleanAbsentPeerIds.clear();
      record.lastAttemptedPeerId = undefined;
      record.collectionDeadlineAt = now
        + this.options.maxBackoffMs;
    }
    if (record.phase === 'backoff') {
      if (now < record.nextRetryAt) {
        this.touch(slotKey, record);
        return { slotKey, record, suppressed: true };
      }
      // A deadline only opens a new collection cycle. It never earns another
      // failure/backoff without fresh clean-absence evidence from every peer.
      record.phase = 'collecting';
      record.backoffKind = undefined;
      record.attemptedPeerIds.clear();
      record.cleanAbsentPeerIds.clear();
      record.collectionDeadlineAt = now
        + this.options.maxBackoffMs;
      record.nextRetryAt = 0;
    } else if (record.nextRetryAt > 0) {
      // Every known peer was asked, the curator roster is unconfirmed. The
      // target stays eligible, so each pass still looks for the curator; only
      // the peers already asked wait for the end of the pause.
      if (now >= record.nextRetryAt) {
        rememberBounded(this.unconfirmedPauses, slotKey,
          { fingerprint, ended: this.endedPauses(slotKey, fingerprint) + 1 }, this.options.maxEntries);
        record.attemptedPeerIds.clear();
        record.cleanAbsentPeerIds.clear();
        record.collectionDeadlineAt = now + this.options.maxBackoffMs;
        record.nextRetryAt = 0;
      }
    } else if (now >= record.collectionDeadlineAt) {
      // Expired partial evidence fails open and releases its cache slot. Return
      // evidence-free for this pass so a repeatedly ineligible roster cannot
      // refresh all collecting entries just before capacity admission runs.
      this.records.delete(slotKey);
      return { slotKey, suppressed: false };
    }

    this.touch(slotKey, record);
    return { slotKey, record, suppressed: false };
  }

  private enterBackoff(target: VmRecoveryRotationTarget, record: MutableRotationRecord, kind: NonNullable<VmReconcileRotationRecord['backoffKind']>): void {
    const slotKey = this.slotKey(target);
    record.failures += 1;
    record.phase = 'backoff';
    record.backoffKind = kind;
    record.collectionDeadlineAt = 0;
    record.nextRetryAt = this.newAssets.nextRoundAt(target, this.options.now() + this.retryPauseMs(slotKey, record, record.failures));
  }

  /** The base pause, grown with every failure up to the longest, spread by up to a fifth either way. */
  private retryPauseMs(
    slotKey: string, record: MutableRotationRecord, failures: number, growth = 2, longestMs = this.options.maxBackoffMs,
  ): number {
    const exponentialBackoff = Math.min(
      longestMs,
      this.options.baseBackoffMs
        * growth ** Math.max(0, failures - 1),
    );
    const jitterSample = createHash('sha256')
      .update(`${this.options.peerId()}\0${slotKey}\0${record.fingerprint}\0${failures}`)
      .digest()
      .readUInt32BE(0) / 0x1_0000_0000;
    return Math.min(
      longestMs,
      Math.max(1, Math.round(exponentialBackoff * (0.8 + jitterSample * 0.4))),
    );
  }

  private endedPauses(slotKey: string, fingerprint: string): number {
    const pauses = this.unconfirmedPauses.get(slotKey);
    return pauses?.fingerprint === fingerprint ? pauses.ended : 0;
  }

  /**
   * For the log: the assets of a graph that wait because every known peer was asked in vain while the curator
   * roster is unconfirmed. Something is returned only when a pause began since the last call, and not while a
   * returned pause runs, unless the new one is in an earlier round (an asset that went missing just now).
   */
  takeUnconfirmedPause(localCgId: string): {
    readonly assets: number; readonly peers: number; readonly rounds: number; readonly retryInMs: number;
  } | undefined {
    const now = this.options.now();
    const waiting = [...this.records].filter(([, record]) => record.localCgId === localCgId
      && record.phase === 'collecting' && record.nextRetryAt > now);
    const begun = waiting.filter(([, record]) => record.pauseIsNew);
    if (begun.length === 0) return undefined;
    for (const [, record] of begun) record.pauseIsNew = false;
    const rounds = 1 + Math.min(...begun.map(([slotKey, record]) => this.endedPauses(slotKey, record.fingerprint)));
    const endsAt = Math.min(...begun.map(([, record]) => record.nextRetryAt));
    const reported = this.reportedPauses.get(localCgId);
    if (reported && now < reported.endsAt && rounds >= reported.rounds) return undefined;
    rememberBounded(this.reportedPauses, localCgId, { rounds, endsAt }, this.options.maxAdmissionCursors);
    return {
      assets: waiting.length,
      peers: Math.max(...begun.map(([, record]) => record.candidatePeerIds.size)),
      rounds,
      retryInMs: Math.ceil(endsAt - now),
    };
  }

  uncreditedOrder(record: VmReconcileRotationRecord): string[] {
    const candidates = [...record.candidatePeerIds];
    if (candidates.length === 0) return candidates;
    const lastIndex = record.lastAttemptedPeerId === undefined
      ? -1
      : candidates.indexOf(record.lastAttemptedPeerId);
    const start = lastIndex < 0 ? 0 : (lastIndex + 1) % candidates.length;
    return [
      ...candidates.slice(start),
      ...candidates.slice(0, start),
    ].filter((peerId) => !record.attemptedPeerIds.has(peerId));
  }

  private replacement(requestingCgId?: string): [string, MutableRotationRecord] | undefined {
    if (this.records.size < this.options.maxEntries) {
      return undefined;
    }
    const now = this.options.now();
    for (const entry of this.records) {
      const [, record] = entry;
      if (
        (record.phase === 'backoff' && now < record.nextRetryAt)
        || (record.phase === 'collecting' && now < (record.nextRetryAt || record.collectionDeadlineAt))
      ) continue;
      return entry;
    }
    if (!requestingCgId) return undefined;
    const countsByCg = new Map<string, number>();
    for (const record of this.records.values()) {
      countsByCg.set(record.localCgId, (countsByCg.get(record.localCgId) ?? 0) + 1);
    }
    if ((countsByCg.get(requestingCgId) ?? 0) !== 0) return undefined;
    for (const entry of this.records) {
      if ((countsByCg.get(entry[1].localCgId) ?? 0) > 1) return entry;
    }
    return undefined;
  }

  private canInstall(requestingCgId?: string): boolean {
    if (this.records.size < this.options.maxEntries) {
      return true;
    }
    return this.replacement(requestingCgId) !== undefined;
  }

  private install(slotKey: string, record: MutableRotationRecord): boolean {
    if (this.options.closed() || this.records.has(slotKey)) {
      return false;
    }
    const replacement = this.replacement(record.localCgId);
    if (!replacement) {
      if (this.records.size >= this.options.maxEntries) {
        return false;
      }
      this.records.set(slotKey, record);
      return this.records.get(slotKey) === record;
    }

    // Donation and requester installation are one synchronous state transition.
    // Restore the donor if installation exits or throws before ownership moves.
    const [replacementKey, replacementRecord] = replacement;
    let installed = false;
    this.records.delete(replacementKey);
    try {
      if (this.options.closed() || this.records.has(slotKey)) {
        return false;
      }
      this.records.set(slotKey, record);
      installed = this.records.get(slotKey) === record;
      return installed;
    } finally {
      if (!installed && !this.records.has(replacementKey)) {
        this.records.set(replacementKey, replacementRecord);
      }
    }
  }

  settle(target: VmRecoveryRotationTarget, peerId: string | undefined, disposition: 'found' | 'clean-absent' | 'incomplete', expectedCandidatePeerIds: readonly string[], capturedRecord: VmReconcileRotationRecord, unavailablePeerIds: ReadonlySet<string> = new Set()): void {
    if (this.options.closed()) return;
    const slotKey = this.slotKey(target);
    const record = this.records.get(slotKey);
    if (!record || record !== capturedRecord) return;
    if (!this.membershipMatches(
      record.candidatePeerIds,
      expectedCandidatePeerIds,
    )) return;
    if (peerId !== undefined && !record.candidatePeerIds.has(peerId)) return;

    if (peerId !== undefined) {
      record.attemptedPeerIds.add(peerId);
      // This attempt gave a verdict: an earlier setback with the peer is history.
      record.streamSetbackPeerIds?.delete(peerId);
      if (disposition === 'clean-absent') record.cleanAbsentPeerIds.add(peerId);
      // Preserve fairly accumulated proof progress while other targets share
      // the bounded peer budget. A cycle expires only after this slot itself
      // stops making physical progress for the effective maximum.
      record.collectionDeadlineAt = this.options.now()
        + this.options.maxBackoffMs;
    }
    const scheduledEveryPeer = [...record.candidatePeerIds]
      .every((candidatePeerId) => record.attemptedPeerIds.has(candidatePeerId)
        || unavailablePeerIds.has(candidatePeerId));
    const cleanAbsentFromEveryPeer = [...record.candidatePeerIds]
      .every((candidatePeerId) => record.cleanAbsentPeerIds.has(candidatePeerId));
    if (scheduledEveryPeer && record.inTurns) {
      this.records.delete(slotKey);
      return;
    }
    if (cleanAbsentFromEveryPeer && record.curatorRosterConfirmed) {
      this.enterBackoff(target, record, 'clean-absence');
    } else if (scheduledEveryPeer && record.curatorRosterConfirmed) {
      // This is retry suppression only, never absence proof. It prevents a
      // legacy peer that ignores the exact filter from replaying the same
      // bounded prefix at elevated priority every sweep.
      this.enterBackoff(target, record, 'incomplete-cycle');
    } else if (!record.curatorRosterConfirmed && record.nextRetryAt === 0
      && [...record.candidatePeerIds].every((candidatePeerId) => record.attemptedPeerIds.has(candidatePeerId))) {
      // A peer asked just after a publish may not hold the asset yet, so ask
      // again soon. When the cache is full, other assets wait for a slot: keep
      // the ordinary maximum then, or taking turns in the slots would multiply
      // the requests to the same few peers.
      record.pauseIsNew = true;
      record.nextRetryAt = this.newAssets.nextRoundAt(target, this.options.now() + (this.records.size >= this.options.maxEntries
        ? this.options.maxBackoffMs
        : this.retryPauseMs(slotKey, record, this.endedPauses(slotKey, record.fingerprint) + 1,
          UNCONFIRMED_PAUSE_GROWTH, UNCONFIRMED_LONGEST_PAUSE_FACTOR * this.options.maxBackoffMs)));
    }
    this.touch(slotKey, record);
  }

  release(target: VmRecoveryRotationTarget, peerId: string, capturedRecord: VmReconcileRotationRecord, turn: Exclude<VmRecoveryTurnDecision, 'settle'>): void {
    if (this.options.closed()) return;
    const slotKey = this.slotKey(target);
    const record = this.records.get(slotKey);
    if (!record || record !== capturedRecord || record.inTurns) return;
    record.attemptedPeerIds.delete(peerId);
    if (turn !== 'goes-alone-next') (record.streamSetbackPeerIds ??= new Set()).add(peerId);
    if (turn !== 'retain-for-stream-retry') record.lastAttemptedPeerId = undefined;
    this.touch(slotKey, record);
  }
}
