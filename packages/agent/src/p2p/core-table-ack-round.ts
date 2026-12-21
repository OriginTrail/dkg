/**
 * StorageACK candidates from the publish chain's sharding table. A round maps
 * table identities to peers ({@link CoreTableDirectory}), dials the members it
 * is not connected to ({@link CoreTableReachability}), then lets the usual
 * discovery round preflight, probe and rank them with the connected Cores.
 * When the round is decided it learns which peers ACKed, and logs one line
 * that says what happened to every table member.
 */

import { boundedDeclineCodeLabel, resolveWithinAbort } from '@origintrail-official/dkg-core';
import type {
  ACKCanonicalCandidatePeerSelectionResult,
  ACKRoundSettlement,
  ACKTableCandidateRanking,
} from '@origintrail-official/dkg-publisher';
import {
  CoreTableDirectory,
  type CoreTableDirectoryPorts,
  type CoreTableSnapshot,
} from './core-table-directory.js';
import {
  CORE_TABLE_DIAL_PHASE_MS,
  CoreTableReachability,
  type CoreTableReachabilityPorts,
  type CoreTableUnreachableReason,
} from './core-table-reachability.js';

/** An ACK this recent, with no failure since, ranks a peer first. */
export const ACK_HEALTHY_WINDOW_MS = 15 * 60_000;
const MAX_HEALTH_ENTRIES = 1024;
const MAX_LOGGED_UNREACHABLE = 16;
const ACK_DECLINE_PREFIX = 'STORAGE_ACK_DECLINE:';

export interface CoreTableACKRoundsPorts extends CoreTableDirectoryPorts, CoreTableReachabilityPorts {
  /** Live connected peers, without this node. */
  connectedPeers(): string[];
  isAcceptedPeer(peerId: string): boolean;
  /** The peer is known to serve this StorageACK protocol. */
  isACKCapable(peerId: string, protocol: string): boolean;
  /** Ask for the network phonebook; called when a member has no known peer. */
  requestPhonebook?(): void;
  log(message: string, protocol: string): void;
}

export interface CoreTableRoundInput {
  readonly signal?: AbortSignal;
  readonly protocol: string;
  readonly requiredACKs: number;
  readonly ackCandidatePeerIds?: readonly string[];
  /** This node may ACK its own publish. */
  readonly localAvailable: boolean;
  /** The discovery round over `connectedPeers`, ranked by `table`. */
  resolveRound(
    connectedPeers: readonly string[],
    table: ACKTableCandidateRanking,
    signal: AbortSignal,
  ): Promise<ACKCanonicalCandidatePeerSelectionResult>;
}

interface RoundPlan {
  readonly protocol: string;
  readonly table: number;
  readonly resolved: number;
  readonly connected: number;
  readonly dialed: number;
  readonly admitted: number;
  readonly capable: number;
  /** Members this round did not ask, by identity. */
  readonly notAsked: ReadonlyMap<bigint, CoreTableUnreachableReason>;
}

interface PeerHealth {
  ackAt: number;
  failedAt: number;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function peerIdSet(ids: readonly string[] | undefined): Set<string> {
  return new Set((ids ?? []).map((id) => id.trim()).filter((id) => id.length > 0));
}

function formatCounts(counts: ReadonlyMap<string, number>): string {
  return `{${[...counts].map(([code, n]) => `${code}:${n}`).join(',')}}`;
}

function routes(member: CoreTableSnapshot['members'][number]): string[] {
  return member.peerId && member.source !== 'self' ? [member.peerId, ...(member.alternatives ?? [])] : [];
}

export class CoreTableACKRounds {
  readonly directory: CoreTableDirectory;
  private readonly reachability: CoreTableReachability;
  private readonly plans = new WeakMap<readonly string[], RoundPlan>();
  private readonly health = new Map<string, PeerHealth>();

  constructor(private readonly ports: CoreTableACKRoundsPorts) {
    this.directory = new CoreTableDirectory(ports);
    this.reachability = new CoreTableReachability(ports);
  }

  private now(): number { return this.ports.now?.() ?? Date.now(); }

  /** The round's candidates; undefined when no table was ever read, so the caller asks connected Cores. */
  async resolve(input: CoreTableRoundInput): Promise<ACKCanonicalCandidatePeerSelectionResult | undefined> {
    const budget = new AbortController();
    const signal = input.signal ? AbortSignal.any([input.signal, budget.signal]) : budget.signal;
    // Stop scheduling probes before the hard cutoff. Leave a second for
    // final admission filtering and for returning the selected peers.
    const probes = new AbortController();
    const probeSignal = AbortSignal.any([signal, probes.signal]);
    const stopProbes = setTimeout(() => probes.abort(), CORE_TABLE_DIAL_PHASE_MS - 1_000);
    const timer = setTimeout(() => budget.abort(), CORE_TABLE_DIAL_PHASE_MS);
    try {
      const result = await resolveWithinAbort(() => this.discover(input, signal, probeSignal), signal);
      input.signal?.throwIfAborted();
      return result ?? undefined;
    } finally {
      clearTimeout(stopProbes);
      clearTimeout(timer);
    }
  }

  private async discover(input: CoreTableRoundInput, signal: AbortSignal, probeSignal: AbortSignal): Promise<ACKCanonicalCandidatePeerSelectionResult | undefined> {
    // Leave four seconds of the probe window for connected peers,
    // including members reached near the end of a slow dial batch.
    const deadline = this.now() + CORE_TABLE_DIAL_PHASE_MS - 5_000;
    let snapshot: CoreTableSnapshot;
    try {
      snapshot = await this.directory.snapshot({ signal });
    } catch (err) {
      this.ports.log(`[ACKCollector] Sharding table unavailable, asking connected Cores only: ${message(err)}`, input.protocol);
      return undefined;
    }
    signal.throwIfAborted();
    const connectedBefore = new Set(this.ports.connectedPeers());
    const dialed = new Set<string>();
    const failed = new Map<string, CoreTableUnreachableReason>();
    await this.dial(snapshot, input, dialed, failed, deadline, signal);
    signal.throwIfAborted();
    let selection = await this.select(snapshot, input, dialed, probeSignal);
    signal.throwIfAborted();
    if (this.now() < deadline && !probeSignal.aborted && selection.peers.length < input.requiredACKs && !snapshot.fresh) {
      // Members may have joined since the cached read: read the chain again
      // before this round is left short of quorum.
      const known = new Set(snapshot.members.flatMap(routes));
      // A slow refresh must not discard the first selection at the hard cutoff.
      const fresh = await this.directory.snapshot({ fresh: true, signal: probeSignal }).catch(() => undefined);
      signal.throwIfAborted();
      if (fresh) snapshot = fresh;
      if (fresh?.members.flatMap(routes).some(peer => !known.has(peer))) {
        await this.dial(snapshot, input, dialed, failed, deadline, signal);
        signal.throwIfAborted();
        selection = await this.select(snapshot, input, dialed, probeSignal);
      }
    }
    signal.throwIfAborted();
    const plan = this.plan(snapshot, input, selection, connectedBefore, dialed, failed);
    if (plan.table > plan.resolved) this.ports.requestPhonebook?.();
    this.plans.set(selection.peers, plan);
    return selection;
  }

  private async dial(
    snapshot: CoreTableSnapshot,
    input: CoreTableRoundInput,
    dialed: Set<string>,
    failed: Map<string, CoreTableUnreachableReason>,
    deadline: number, signal: AbortSignal,
  ): Promise<void> {
    const allowlist = peerIdSet(input.ackCandidatePeerIds);
    const targets = snapshot.members.flatMap(member => routes(member)
      .filter(peerId => !failed.has(peerId) && (!allowlist.size || allowlist.has(peerId)))
      .map(peerId => ({ peerId, stakeRank: member.stakeRank })));
    if (targets.length === 0) return;
    const result = await this.reachability.reach(targets, { budgetMs: Math.max(0, deadline - this.now()), signal });
    for (const peerId of result.dialed) dialed.add(peerId);
    for (const [peerId, reason] of result.unreachable) failed.set(peerId, reason);
  }

  private select(
    snapshot: CoreTableSnapshot,
    input: CoreTableRoundInput,
    dialed: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<ACKCanonicalCandidatePeerSelectionResult> {
    const members = new Set<string>();
    const stakeRank = new Map<string, number>();
    for (const member of snapshot.members) {
      for (const peerId of routes(member)) {
        members.add(peerId);
        if (!stakeRank.has(peerId)) stakeRank.set(peerId, member.stakeRank);
      }
    }
    return input.resolveRound(this.ports.connectedPeers(), {
      ackHealthy: this.healthyPeers(), members, dialed, stakeRank,
    }, signal);
  }

  private plan(
    snapshot: CoreTableSnapshot,
    input: CoreTableRoundInput,
    selection: ACKCanonicalCandidatePeerSelectionResult,
    connectedBefore: ReadonlySet<string>,
    dialed: ReadonlySet<string>,
    failed: ReadonlyMap<string, CoreTableUnreachableReason>,
  ): RoundPlan {
    const asked = new Set(selection.peers);
    const live = new Set(this.ports.connectedPeers());
    const allowlist = peerIdSet(input.ackCandidatePeerIds);
    const notAsked = new Map<bigint, CoreTableUnreachableReason>();
    let resolved = 0;
    let connected = 0;
    let admitted = 0;
    let capable = 0;
    for (const member of snapshot.members) {
      const peerId = member.peerId;
      if (!peerId) {
        notAsked.set(member.identityId, 'unresolved');
        continue;
      }
      resolved++;
      if (member.source === 'self') {
        if (!input.localAvailable) notAsked.set(member.identityId, 'no-ack-protocol');
        continue;
      }
      if (connectedBefore.has(peerId)) connected++;
      const accepted = live.has(peerId) && this.ports.isAcceptedPeer(peerId);
      const supportsACK = accepted && this.ports.isACKCapable(peerId, input.protocol);
      if (accepted) admitted++;
      if (supportsACK) capable++;
      if (routes(member).some(peer => asked.has(peer))) continue;
      notAsked.set(member.identityId, allowlist.size > 0 && !allowlist.has(peerId) ? 'not-allowlisted'
        : failed.get(peerId)
          ?? (!live.has(peerId) ? 'dial-failed'
            : this.ports.isQuarantined(peerId) ? 'quarantined'
              : accepted && !supportsACK ? 'no-ack-protocol' : 'not-admitted'));
    }
    return {
      protocol: input.protocol,
      table: snapshot.members.length,
      resolved,
      connected,
      dialed: snapshot.members.filter((member) => member.peerId && dialed.has(member.peerId)).length,
      admitted,
      capable,
      notAsked,
    };
  }

  private healthyPeers(): ReadonlySet<string> {
    const now = this.now();
    const healthy = new Set<string>();
    for (const [peerId, health] of this.health) {
      if (health.ackAt > health.failedAt && now - health.ackAt <= ACK_HEALTHY_WINDOW_MS) healthy.add(peerId);
    }
    return healthy;
  }

  private mark(peerId: string, field: keyof PeerHealth, at: number): void {
    const health = this.health.get(peerId) ?? { ackAt: Number.NEGATIVE_INFINITY, failedAt: Number.NEGATIVE_INFINITY };
    health[field] = at;
    this.health.delete(peerId);
    this.health.set(peerId, health);
    if (this.health.size > MAX_HEALTH_ENTRIES) this.health.delete(this.health.keys().next().value as string);
  }

  /** Learn from a decided round; a round that missed quorum makes the next one re-read the table. */
  settle(round: ACKRoundSettlement): void {
    const now = this.now();
    for (const ack of round.acks) {
      if (round.identityVerified) this.directory.learnACK(ack.nodeIdentityId, ack.peerId);
      this.mark(ack.peerId, 'ackAt', now);
    }
    const declined = new Map<string, number>();
    let failed = 0;
    for (const outcome of round.outcomes) {
      const reason = outcome.reason;
      // No terminal reason means no answer yet, as with `no_response`.
      if (!reason || reason === 'ACK' || reason.startsWith('ACK:') || reason === 'no_response') continue;
      this.mark(outcome.peerId, 'failedAt', now);
      if (reason.startsWith(ACK_DECLINE_PREFIX)) {
        const code = boundedDeclineCodeLabel(reason.slice(ACK_DECLINE_PREFIX.length));
        declined.set(code, (declined.get(code) ?? 0) + 1);
      } else {
        failed++;
      }
    }
    if (round.acks.length < round.required) this.directory.invalidate();
    const plan = this.plans.get(round.candidates);
    if (!plan) return;
    this.plans.delete(round.candidates);
    const unreachable = [...plan.notAsked].slice(0, MAX_LOGGED_UNREACHABLE)
      .map(([identityId, reason]) => `${identityId}:${reason}`);
    if (plan.notAsked.size > MAX_LOGGED_UNREACHABLE) unreachable.push(`+${plan.notAsked.size - MAX_LOGGED_UNREACHABLE}`);
    this.ports.log(
      `[ACKCollector] Sharding-table round (protocol=${plan.protocol}): table=${plan.table} ` +
      `resolved=${plan.resolved} unresolved=${plan.table - plan.resolved} connected=${plan.connected} ` +
      `dialed=${plan.dialed} admitted=${plan.admitted} capable=${plan.capable} asked=${round.candidates.length} ` +
      `acked=${round.acks.length}/${round.required} declined=${formatCounts(declined)} failed=${failed} ` +
      `notAsked=${plan.notAsked.size} unreachable=${unreachable.join(',') || 'none'}`,
      plan.protocol,
    );
  }
}

const roundsByHost = new WeakMap<object, Map<string, CoreTableACKRounds>>();

/** One table source per agent and publish chain, created on first use. */
export function coreTableACKRoundsFor(
  host: object,
  chainId: string,
  create: () => CoreTableACKRounds,
): CoreTableACKRounds {
  let byChain = roundsByHost.get(host);
  if (!byChain) {
    byChain = new Map();
    roundsByHost.set(host, byChain);
  }
  let rounds = byChain.get(chainId);
  if (!rounds) {
    rounds = create();
    byChain.set(chainId, rounds);
  }
  return rounds;
}

/** The table source if a round ever created one; settling never creates one. */
export function peekCoreTableACKRounds(host: object, chainId: string): CoreTableACKRounds | undefined {
  return roundsByHost.get(host)?.get(chainId);
}
