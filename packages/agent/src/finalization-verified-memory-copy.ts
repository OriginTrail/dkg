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

export type ResolvedVerifiedMemoryCopy =
  | { kind: 'unmatched' }
  | { kind: 'receiptless' }
  | { kind: 'receipt-backed'; resolution: Extract<ConfirmedGraphScopedVmResolution, { status: 'verified' }> };

/** A replay owns one lazy read, including its failure; no later phase rereads the store. */
export type VerifiedMemoryCopyReader = () => Promise<ResolvedVerifiedMemoryCopy>;
export function replayVerifiedMemoryReader(read: VerifiedMemoryCopyReader): VerifiedMemoryCopyReader {
  let result: Promise<ResolvedVerifiedMemoryCopy> | undefined;
  return () => result ??= Promise.resolve().then(read);
}

/** Compatibility projection for callers that only need exact-copy classification. */
export async function findExactVerifiedMemoryCopy(store: TripleStore, query: ExactVerifiedMemoryCopyQuery): Promise<ExactVerifiedMemoryCopy | undefined> {
  const copy = await resolveExactVerifiedMemoryCopy(store, query);
  return copy.kind === 'unmatched' ? undefined : copy.kind;
}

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
export async function resolveExactVerifiedMemoryCopy(
  store: TripleStore,
  query: ExactVerifiedMemoryCopyQuery,
): Promise<ResolvedVerifiedMemoryCopy> {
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
  if (resolution.status !== 'verified') return { kind: 'unmatched' };
  const { envelope } = resolution;
  if (
    envelope.publicTripleCount !== candidate.publicTripleCount
    || envelope.privateTripleCount !== candidate.privateTripleCount
    || optionalHex(envelope.privateMerkleRoot) !== optionalHex(candidate.privateMerkleRoot)
  ) return { kind: 'unmatched' };
  if (envelope.transactionHash === undefined) return { kind: 'receiptless' };
  return envelope.transactionHash.toLowerCase() === candidate.msg.txHash.toLowerCase()
    ? { kind: 'receipt-backed', resolution }
    : { kind: 'unmatched' };
}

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
  verifiedMemory?: VerifiedMemoryCopyReader,
): Promise<void> {
  const { ual } = candidate.scope;
  let held = false;
  try {
    held = (await (verifiedMemory ? verifiedMemory() : resolveExactVerifiedMemoryCopy(store, {
      contextGraphId,
      candidate,
      merkleRoot: candidate.msg.kcMerkleRoot,
    }))).kind !== 'unmatched';
  } catch {
    // The warning below still names the miss.
  }
  if (held) {
    log.info(ctx, `Finalization: ${ual} is already in Verified Memory; it needs no graph-scoped SWM head`);
    return;
  }
  log.warn(ctx, `Finalization: no matching graph-scoped SWM head for ${ual}`);
}
