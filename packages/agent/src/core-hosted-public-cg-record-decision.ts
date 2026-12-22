// SPDX-License-Identifier: Apache-2.0

import { isAdmittedContextGraphSubscription, isContextGraphSubscriptionStoredAgain } from './context-graph-subscription-policy.js';
import type { ContextGraphSub } from './dkg-agent-types.js';

/**
 * What one attempt to record a public Context Graph as core-hosted achieved.
 * Only `recorded` and `already-recorded` mean the chain-driven VM reconciler
 * will sweep the graph; when the caller asked for durability they also mean
 * the host-only row is in the subscription store.
 */
export type CoreHostedPublicCgRecordOutcome =
  | 'recorded'
  | 'already-recorded'
  /** The on-chain access policy is curated: not the public VM path. */
  | 'curated'
  /** Liveness or access policy could not be established right now. */
  | 'policy-unknown'
  | 'invalid-id'
  | 'vm-reconcile-disabled'
  /** Shutdown started, or a restart superseded this attempt. */
  | 'closed'
  /** The row is in memory but the strict store write failed. */
  | 'persist-failed'
  /**
   * The namespace has a persisted subscription row that is dormant (not yet
   * rehydrated). Writing a fresh host-only row would overwrite its member
   * intent and reconcile watermark, so recording waits for activation.
   */
  | 'dormant'
  | 'activating'
  /**
   * The namespace is a member subscription with no on-chain binding yet; the
   * subscription's own authoritative binding must settle first.
   */
  | 'binding-pending'
  /**
   * The namespace is bound to a different, still-live Context Graph (a
   * member subscription, or a hosted graph whose copies still need it). One
   * local namespace reconciles one on-chain graph, so this graph's copies
   * there could not be promoted.
   */
  | 'namespace-conflict';

/**
 * The local id a hosted public Context Graph is recorded and reconciled under:
 * the SWM namespace the StorageACK copy was written to. That is the
 * publisher-supplied `swmGraphId` when present, otherwise the numeric id
 * itself. The reconciler reads workspace heads and writes VM metadata only in
 * its row's own namespace, so any other choice (an existing mapping for the
 * on-chain id, for instance) would leave the ACKed copy where promotion never
 * looks.
 */
export function resolveCoreHostedPublicCgLocalId(input: Readonly<{
  /** The on-chain id, parsed or as a request carries it (normalized here). */
  onChainId: bigint | string;
  swmGraphId?: string;
}>): string {
  const onChainId = canonicalOnChainIdString(input.onChainId);
  // An all-numeric local Context Graph id is still a valid cleartext hint.
  // Only the empty string and the on-chain id itself carry no information.
  // A chain-discovered name-hash placeholder of the same graph (#2744) is not
  // a separate namespace: writing the row under the verified cleartext id
  // makes the canonical setter adopt and retire the placeholder.
  return input.swmGraphId && input.swmGraphId !== onChainId
    ? input.swmGraphId
    : onChainId;
}

function canonicalOnChainIdString(onChainId: bigint | string): string {
  if (typeof onChainId === 'bigint') return onChainId.toString();
  try {
    return BigInt(onChainId).toString();
  } catch {
    return onChainId; // not an on-chain id; recording declines it as invalid
  }
}

/** True when the durable row already records this exact hosted binding. */
export function isCoreHostedPublicCgRecorded(
  existing: ContextGraphSub | undefined,
  onChainId: string,
): boolean {
  return existing?.coreHosted === true && existing.onChainId === onChainId;
}

export type NamespaceProof = { source: 'local' | 'caller' } | { source: 'chain'; commitment: string };
export type NamespaceInput = NamespaceProof | { source: 'numeric' | 'legacy' | 'ledger' | 'verify' };

export interface CoreHostingRequest {
  contextGraphId: string;
  localCgId: string;
  evidence: NamespaceInput;
  durable: boolean;
  nudge: boolean;
}

export function hostingRequest(contextGraphId: string, swmGraphId?: string,
  options: { durable?: boolean; nudge?: boolean } = {}, evidence: NamespaceInput = { source: 'legacy' },
): CoreHostingRequest {
  const localCgId = resolveCoreHostedPublicCgLocalId({ onChainId: contextGraphId, swmGraphId });
  return { contextGraphId, localCgId, evidence, durable: options.durable === true, nudge: options.nudge !== false };
}

export function ackFlightKey({ contextGraphId, localCgId, evidence }: CoreHostingRequest): string {
  return JSON.stringify([contextGraphId, localCgId, evidence.source, evidence.source === 'chain' ? evidence.commitment : null]);
}

interface HostingFacts {
  installing: boolean;
  dormant: boolean;
  numeric: boolean;
  generation: number;
  nameConflict(): boolean;
  commitment(): string;
  wireId(name: string): string;
}

type CheckRetirement = { action: 'check-retirement'; row: ContextGraphSub; id: string; generation: number };
export type HostedTarget = ContextGraphSub & { coreHosted: true; onChainId: string };
type WriteHost = { action: 'host'; hosted: HostedTarget };
type HostingStop = 'already-recorded' | 'namespace-conflict' | 'binding-pending' | 'dormant' | 'activating';

type HostingStep = HostingStop | 'policy-unknown' | 'curated' | WriteHost | CheckRetirement
  | { action: 'read-namespace' } | { action: 'read-policy' };
type Observation =
  | { kind: 'namespace'; result: NamespaceProof | { kind: 'conflict' | 'different-slot' | 'unavailable' } }
  | { kind: 'policy'; access: 0 | 1 | null }
  | { kind: 'retirement'; host: CheckRetirement; live: boolean };

/** One attempt owns read order and namespace evidence. The recorder supplies
 * fresh subscription facts after each await, including the final liveness read. */
export class CoreHostingAttempt {
  private proof?: NamespaceProof;
  private readonly lookup?: 'verify' | 'ledger';
  private publicPolicy = false;
  constructor(private readonly id: string, input: NamespaceInput) {
    if (input.source === 'chain' || input.source === 'local' || input.source === 'caller') this.proof = input;
    else if (input.source === 'verify' || input.source === 'ledger') this.lookup = input.source;
  }

  advance(existing: ContextGraphSub | undefined, facts: HostingFacts, observation?: Observation): HostingStep {
    const id = this.id;
    if (observation?.kind === 'namespace') {
      const { result } = observation;
      if ('source' in result) this.proof = result;
      // Only the public caller-verified path tolerates an unavailable lookup.
      else if (this.lookup === 'verify' && result.kind !== 'conflict') this.proof = { source: 'caller' };
      else return 'binding-pending';
    }
    if (observation?.kind === 'policy') {
      if (observation.access !== 0) return observation.access === 1 ? 'curated' : 'policy-unknown';
      this.publicPolicy = true;
    }
    if (facts.installing) return 'activating';
    if (isCoreHostedPublicCgRecorded(existing, id)) return 'already-recorded';
    if (facts.nameConflict()) return 'namespace-conflict';
    if (facts.dormant && !isAdmittedContextGraphSubscription(existing)) return 'dormant';
    if (!facts.numeric && !this.proof && (this.lookup === 'verify' || (this.lookup === 'ledger'
      && existing?.onChainHash !== undefined && existing.onChainId !== undefined && existing.onChainId !== id
      && facts.wireId(existing.onChainHash) !== facts.commitment()))) {
      return this.publicPolicy ? 'binding-pending' : { action: 'read-namespace' };
    }
    if (existing?.subscribed) {
      if (existing.onChainId === undefined && !this.proof && !facts.numeric) return 'binding-pending';
      if (existing.onChainId !== undefined && existing.onChainId !== id) return 'namespace-conflict';
    }
    const predecessor = existing?.onChainId !== undefined && existing.onChainId !== id;
    if (predecessor && this.proof?.source === 'local') return 'binding-pending';
    if (!this.publicPolicy) return { action: 'read-policy' };
    if (observation?.kind === 'retirement') {
      return finishCoreHostingRetirement(existing, id, { ...facts, proof: this.proof }, observation.host, observation.live);
    }
    if (existing?.onChainId !== undefined && predecessor) return {
      action: 'check-retirement', row: existing, id: existing.onChainId, generation: facts.generation,
    };
    const row = existing ?? { syncMode: 'always-on' as const, subscribed: false, synced: false };
    return { action: 'host', hosted: { ...row, onChainId: id, coreHosted: true } };
  }
}

/** A retirement verdict belongs only to the predecessor that triggered the read.
 * Merge from the latest eligible row so concurrent metadata updates survive. */
function finishCoreHostingRetirement(
  existing: ContextGraphSub | undefined, id: string, facts: HostingFacts & { proof?: NamespaceProof }, host: CheckRetirement, live: boolean,
): HostingStop | WriteHost {
  if (!existing || host.generation !== facts.generation || existing.onChainId !== host.id
    || !isContextGraphSubscriptionStoredAgain(host.row, existing)) return 'binding-pending';
  if (live) return 'namespace-conflict';
  const hosted: HostedTarget = { ...existing, coreHosted: true, onChainId: id };
  if (facts.proof?.source === 'chain') hosted.onChainHash = facts.proof.commitment;
  else if (facts.numeric) delete hosted.onChainHash;
  else if (hosted.onChainHash && facts.wireId(hosted.onChainHash) !== facts.commitment()) return 'binding-pending';
  return { action: 'host', hosted };
}
