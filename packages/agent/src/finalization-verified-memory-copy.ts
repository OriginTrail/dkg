// SPDX-License-Identifier: Apache-2.0

import type { OperationContext } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { resolveConfirmedGraphScopedVm, type ConfirmedGraphScopedVmResolution } from './confirmed-graph-scoped-vm-resolver.js';
import type { ParsedGraphScopedFinalization } from './finalization-graph-envelope.js';
import type {
  ExactVerifiedMemoryCopy,
  ExactVerifiedMemoryCopyQuery,
} from './finalization-recovery-verified-memory.js';

function optionalHex(value: Uint8Array | undefined): string | undefined {
  return value === undefined ? undefined : ethers.hexlify(value).toLowerCase();
}

/**
 * How Verified Memory holds the exact assertion a graph-scoped finalization
 * names, if it does: confirmed metadata for its version, batch and namespace
 * with the same envelope, and stored content that verifies against
 * `merkleRoot`. A copy recorded under another transaction is not that
 * assertion; a copy from the receiptless chain-reconcile lane records none.
 */
export type ExactVerifiedMemoryResolution =
  | { kind: 'absent' | 'different' }
  | { kind: ExactVerifiedMemoryCopy; resolution: Extract<ConfirmedGraphScopedVmResolution, { status: 'verified' }> };

/** The single envelope comparison used by logging, supersession and receipt recovery. */
export async function resolveExactVerifiedMemoryCopy(
  store: TripleStore,
  query: ExactVerifiedMemoryCopyQuery,
): Promise<ExactVerifiedMemoryResolution> {
  const { candidate } = query;
  const subGraphName = candidate.msg.subGraphName || undefined;
  const resolution = await resolveConfirmedGraphScopedVm(store, {
    contextGraphId: query.contextGraphId,
    ual: candidate.scope.ual,
    assertionVersion: BigInt(candidate.assertionVersion),
    merkleRoot: query.merkleRoot,
    kaId: candidate.kaId,
    batchId: candidate.batchId,
    ...(subGraphName ? { subGraphName } : {}),
  });
  if (resolution.status !== 'verified') return { kind: resolution.status === 'absent' ? 'absent' : 'different' };
  const { envelope } = resolution;
  if (
    envelope.publicTripleCount !== candidate.publicTripleCount
    || envelope.privateTripleCount !== candidate.privateTripleCount
    || optionalHex(envelope.privateMerkleRoot) !== optionalHex(candidate.privateMerkleRoot)
  ) return { kind: 'different' };
  if (envelope.transactionHash === undefined) return { kind: 'receiptless', resolution };
  return envelope.transactionHash.toLowerCase() === candidate.msg.txHash.toLowerCase()
    ? { kind: 'receipt-backed', resolution }
    : { kind: 'different' };
}

export function exactVerifiedMemoryCopyOf(observed: ExactVerifiedMemoryResolution): ExactVerifiedMemoryCopy | undefined {
  return observed.kind === 'receiptless' || observed.kind === 'receipt-backed' ? observed.kind : undefined;
}

export async function findExactVerifiedMemoryCopy(
  store: TripleStore,
  query: ExactVerifiedMemoryCopyQuery,
): Promise<ExactVerifiedMemoryCopy | undefined> {
  return exactVerifiedMemoryCopyOf(await resolveExactVerifiedMemoryCopy(store, query));
}

/** One lazy read, including a failed read, owned by exactly one replay attempt. */
export function createVerifiedMemoryReplayObservation(store: TripleStore, query: ExactVerifiedMemoryCopyQuery) {
  let observed: Promise<ExactVerifiedMemoryResolution> | undefined;
  return () => observed ??= resolveExactVerifiedMemoryCopy(store, query);
}
export type VerifiedMemoryReplayObservation = ReturnType<typeof createVerifiedMemoryReplayObservation>;

interface FinalizationHeadLog {
  info(ctx: OperationContext, message: string): void;
  warn(ctx: OperationContext, message: string): void;
}

/**
 * Report a graph-scoped finalization that found no matching SWM head. A node
 * whose Verified Memory already holds the exact assertion has missed nothing,
 * so that case is informational. Every other miss keeps the warning, and so
 * does one whose Verified Memory read fails: this report never changes how the
 * finalization itself is handled.
 */
export async function reportUnmatchedGraphScopedSwmHead(
  store: TripleStore,
  log: FinalizationHeadLog,
  ctx: OperationContext,
  contextGraphId: string,
  candidate: ParsedGraphScopedFinalization,
  observe?: VerifiedMemoryReplayObservation,
): Promise<void> {
  const { ual } = candidate.scope;
  let held = false;
  try {
    held = exactVerifiedMemoryCopyOf(await (observe ? observe() : resolveExactVerifiedMemoryCopy(store, {
      contextGraphId, candidate, merkleRoot: candidate.msg.kcMerkleRoot,
    }))) !== undefined;
  } catch {
    // The warning below still names the miss.
  }
  if (held) {
    log.info(ctx, `Finalization: ${ual} is already in Verified Memory; it needs no graph-scoped SWM head`);
    return;
  }
  log.warn(ctx, `Finalization: no matching graph-scoped SWM head for ${ual}`);
}
