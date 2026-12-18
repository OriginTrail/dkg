// SPDX-License-Identifier: Apache-2.0

import { createOperationContext, type OperationContext } from
  '@origintrail-official/dkg-core';

import { CHAIN_POLICY_READ_TIMEOUT_MS } from '../../dkg-agent-constants.js';
import {
  ContextGraphLiveAuthorityUnsupportedError,
  type ContextGraphLiveAuthority,
} from '@origintrail-official/dkg-chain';
import type { LiveOnChainAccessPolicyUnavailable } from
  '../../registered-context-graph-authority.js';

export type LiveOnChainAccessPolicyState =
  | {
      kind: 'available';
      accessPolicy: 0 | 1;
      /**
       * Present when the policy came from the one-read live authority: the
       * roster observed in the SAME storage read as liveness and policy, so a
       * caller needing it does not issue a third call that could observe a
       * different block.
       */
      participantAgents?: readonly string[];
    }
  | LiveOnChainAccessPolicyUnavailable;

type BoundedPolicyRead<T> =
  | { kind: 'value'; value: T }
  | { kind: 'timeout' };

export interface LiveOnChainAccessPolicyDependencies {
  /**
   * The deadline `runBoundedRead` applies, quoted in the fail-closed timeout
   * diagnostics. Defaults to the package constant for callers that bound
   * their reads with it.
   */
  readTimeoutMs?: number;
  isContextGraphActiveOnChain:
    | ((onChainId: bigint, signal?: AbortSignal) => Promise<boolean>)
    | undefined;
  getContextGraphAccessPolicy:
    | ((onChainId: bigint, signal?: AbortSignal) => Promise<unknown>)
    | undefined;
  /**
   * `start` receives the bounded read's own signal — the caller's abort and
   * this read's deadline, composed. The one-read live authority uses it: that
   * read is shared in flight, so a timed-out caller must actually LEAVE it
   * rather than walk away while its place in the flight lives on. The point
   * reads below are unshared and keep passing the caller's signal.
   */
  runBoundedRead<T>(
    start: (signal: AbortSignal) => Promise<T>,
    label: string,
    signal?: AbortSignal,
  ): Promise<BoundedPolicyRead<T>>;
  claimMissingLivenessWarning(): boolean;
  /**
   * Rate limit for the single-read fallback warning, which sits on a hot path.
   * `false` = one was written recently, stay quiet. Absent = warn every time.
   */
  claimLiveAuthorityFallbackWarning?(): boolean;
  warn(ctx: OperationContext, message: string): void;
  cacheAccessPolicy(onChainId: string, accessPolicy: 0 | 1): void;
  /**
   * Optional one-read live authority (liveness, policy, roster from a single
   * `getContextGraph` call). `null` = the chain proved the id nonexistent.
   * Rejects with `ContextGraphLiveAuthorityUnsupportedError` when the single
   * read deterministically cannot answer; any other rejection is transient.
   */
  readLiveAuthority?:
    | ((onChainId: bigint, signal?: AbortSignal) => Promise<ContextGraphLiveAuthority | null>)
    | undefined;
}

/**
 * Resolve a candidate numeric id only after a fresh on-chain liveness proof.
 * This module owns the fail-closed state model, timeout diagnostics, and cache
 * update policy; callers provide only the chain and runtime capabilities.
 */
export async function resolveLiveOnChainAccessPolicyState(
  dependencies: LiveOnChainAccessPolicyDependencies,
  onChainId: string,
  opCtx?: OperationContext,
  options: { signal?: AbortSignal } = {},
): Promise<LiveOnChainAccessPolicyState> {
  const result = await observeLiveOnChainAccessPolicy(dependencies, onChainId, opCtx, options);
  return result.kind === 'inactive' ? { kind: 'unavailable', reason: 'chain-access-policy-unknown' } : result;
}

export type LivePolicyObservation = LiveOnChainAccessPolicyState | { kind: 'inactive' };

export async function observeLiveOnChainAccessPolicy(
  dependencies: LiveOnChainAccessPolicyDependencies,
  onChainId: string,
  opCtx?: OperationContext,
  options: { signal?: AbortSignal } = {},
): Promise<LivePolicyObservation> {
  let numericId: bigint;
  try {
    numericId = BigInt(onChainId);
  } catch {
    return { kind: 'unavailable', reason: 'chain-access-policy-unknown' };
  }
  if (numericId <= 0n) return { kind: 'unavailable', reason: 'chain-access-policy-unknown' };

  const readLiveAuthority = dependencies.readLiveAuthority;
  if (readLiveAuthority !== undefined) {
    const resolved = await resolveFromLiveAuthority(
      dependencies, readLiveAuthority, numericId, onChainId, opCtx, options,
    );
    if (resolved !== 'unsupported') return resolved;
    // The single read cannot answer: the three-read path below decides.
  }

  const readLiveness = dependencies.isContextGraphActiveOnChain;
  if (readLiveness === undefined) {
    if (
      dependencies.getContextGraphAccessPolicy !== undefined
      && dependencies.claimMissingLivenessWarning()
    ) {
      dependencies.warn(
        opCtx ?? createOperationContext('share'),
        'Chain adapter implements getContextGraphAccessPolicy but not ' +
        'isContextGraphActiveOnChain — cannot PROVE on-chain context-graph liveness, so ' +
        'public-on-chain CGs will be kept on the ENCRYPTED SWM path (fail-closed). ' +
        'Implement isContextGraphActiveOnChain to enable public-CG plaintext detection.',
      );
    }
    return { kind: 'unavailable', reason: 'chain-access-policy-unknown' };
  }

  const live = await dependencies.runBoundedRead(
    () => readLiveness(numericId, options.signal),
    `isContextGraphActiveOnChain(${onChainId})`,
    options.signal,
  );
  if (live.kind === 'timeout') {
    const detail =
      `isContextGraphActiveOnChain(${onChainId}) timed out after ` +
      `${dependencies.readTimeoutMs ?? CHAIN_POLICY_READ_TIMEOUT_MS}ms`;
    dependencies.warn(
      opCtx ?? createOperationContext('share'),
      `readLiveOnChainAccessPolicy(${onChainId}): ${detail} — ` +
      'treating on-chain access policy as UNKNOWN (fail-closed)',
    );
    return { kind: 'unavailable', reason: 'chain-access-policy-timeout', detail };
  }
  if (live.value !== true) {
    return live.value === false ? { kind: 'inactive' } : { kind: 'unavailable', reason: 'chain-access-policy-unknown' };
  }

  // Never trust the cache for a security downgrade. Numeric ids can be reused
  // across chain/deployment epochs, so a fresh policy read must follow the
  // fresh liveness proof. Successful reads still improve other cached users.
  const readAccessPolicy = dependencies.getContextGraphAccessPolicy;
  if (readAccessPolicy === undefined) {
    return { kind: 'unavailable', reason: 'chain-access-policy-unknown' };
  }
  const policy = await dependencies.runBoundedRead(
    () => readAccessPolicy(numericId, options.signal),
    `getContextGraphAccessPolicy(${onChainId})`,
    options.signal,
  );
  if (policy.kind === 'timeout') {
    const detail =
      `getContextGraphAccessPolicy(${onChainId}) timed out after ` +
      `${dependencies.readTimeoutMs ?? CHAIN_POLICY_READ_TIMEOUT_MS}ms`;
    dependencies.warn(
      opCtx ?? createOperationContext('share'),
      `readLiveOnChainAccessPolicy(${onChainId}): ${detail} — ` +
      'treating on-chain access policy as UNKNOWN (fail-closed)',
    );
    return { kind: 'unavailable', reason: 'chain-access-policy-timeout', detail };
  }
  if (policy.value === 0 || policy.value === 1) {
    dependencies.cacheAccessPolicy(onChainId, policy.value);
    return { kind: 'available', accessPolicy: policy.value };
  }
  return { kind: 'unavailable', reason: 'chain-access-policy-unknown' };
}

const FALLBACK_CAUSE_MAX_CHARS = 300;

function truncateFallbackCause(message: string): string {
  return message.length <= FALLBACK_CAUSE_MAX_CHARS
    ? message
    : `${message.slice(0, FALLBACK_CAUSE_MAX_CHARS)}… (${message.length} chars)`;
}

/**
 * One storage read in place of the liveness + policy pair (and, for private
 * graphs, the roster read the caller would issue next). Every outcome maps to
 * the state the three-read path produces for the same chain fact, so nothing
 * downstream can tell the difference except the number of RPC calls:
 *
 *  - nonexistent id (`null`)  => `chain-access-policy-unknown`, TERMINAL — the
 *    same disposition as a liveness probe returning `false`. Mapping it to a
 *    thrown/`unavailable` outcome would make it RETRYABLE and turn a
 *    permanently-missing graph into an endless promote retry.
 *  - inactive                 => `chain-access-policy-unknown`, checked BEFORE
 *    the policy is looked at: with one tuple nothing structural forces the
 *    liveness-before-policy order the three-read path had, and a deactivated
 *    graph must never read as public.
 *  - active, policy 0|1       => `available`, and only then is the policy
 *    cache written — a deactivated graph must not seed it.
 */
async function resolveFromLiveAuthority(
  dependencies: LiveOnChainAccessPolicyDependencies,
  readLiveAuthority: NonNullable<LiveOnChainAccessPolicyDependencies['readLiveAuthority']>,
  numericId: bigint,
  onChainId: string,
  opCtx: OperationContext | undefined,
  options: { signal?: AbortSignal },
): Promise<LivePolicyObservation | 'unsupported'> {
  let read: BoundedPolicyRead<ContextGraphLiveAuthority | null>;
  try {
    read = await dependencies.runBoundedRead(
      (boundedSignal) => readLiveAuthority(numericId, boundedSignal),
      `getContextGraphLiveAuthority(${onChainId})`,
      options.signal,
    );
  } catch (error) {
    if (
      error instanceof ContextGraphLiveAuthorityUnsupportedError
      || (error instanceof Error && error.name === 'ContextGraphLiveAuthorityUnsupportedError')
    ) {
      // Never silent: this resolution costs one read more than the path it
      // replaces, and on a permanent fault it does so every time. Rate limited
      // and truncated all the same - it is a hot path, and a decode failure
      // quotes the whole return payload.
      if (dependencies.claimLiveAuthorityFallbackWarning?.() ?? true) {
        dependencies.warn(
          opCtx ?? createOperationContext('share'),
          `readLiveOnChainAccessPolicy(${onChainId}): single-read authority unavailable, ` +
          `falling back to the point reads — ${truncateFallbackCause(error.message)}`,
        );
      }
      return 'unsupported';
    }
    // Transient: propagates exactly as a rejected liveness read does today.
    throw error;
  }
  if (read.kind === 'timeout') {
    const detail =
      `getContextGraphLiveAuthority(${onChainId}) timed out after ` +
      `${dependencies.readTimeoutMs ?? CHAIN_POLICY_READ_TIMEOUT_MS}ms`;
    dependencies.warn(
      opCtx ?? createOperationContext('share'),
      `readLiveOnChainAccessPolicy(${onChainId}): ${detail} — ` +
      'treating on-chain access policy as UNKNOWN (fail-closed)',
    );
    return { kind: 'unavailable', reason: 'chain-access-policy-timeout', detail };
  }
  const state = normalizeLiveAuthority(read.value);
  if (state.kind === 'available') dependencies.cacheAccessPolicy(onChainId, state.accessPolicy);
  return state;
}

/** Normalize anchored and numeric tuples identically. Cache and fallback policy belong to the reader. */
export function normalizeLiveAuthority(
  authority: ContextGraphLiveAuthority | null,
): LiveOnChainAccessPolicyState | { kind: 'inactive' } {
  if (authority === null || authority.active !== true) {
    return authority === null || authority.active === false
      ? { kind: 'inactive' } : { kind: 'unavailable', reason: 'chain-access-policy-unknown' };
  }
  const policy = authority.accessPolicy;
  if (policy === 0 || policy === 1) {
    // The roster travels only with a PRIVATE policy - a public graph has no
    // roster consumer. It is passed through untouched: the resolver owns roster
    // validation, and a malformed roster must stay the TERMINAL
    // `chain-participant-authority-invalid` it always was; spreading it here
    // would throw and resurface as a retryable policy failure instead.
    return policy === 1
      ? { kind: 'available', accessPolicy: policy, participantAgents: authority.participantAgents }
      : { kind: 'available', accessPolicy: policy };
  }
  return { kind: 'unavailable', reason: 'chain-access-policy-unknown' };
}
