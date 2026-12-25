// SPDX-License-Identifier: Apache-2.0
import { withRpcRequestContext, type ChainAdapter } from '@origintrail-official/dkg-chain';
import type { NamespaceProof } from './core-hosted-public-cg-record-decision.js';
import type { ContextGraphSub } from './dkg-agent-types.js';

interface HostingContext {
  chain: ChainAdapter;
  subscription(): ContextGraphSub | undefined;
  nameCommitment(): string;
  readLocal(signal?: AbortSignal): Promise<string | null>;
}

/** Shared by ACK admission, ledger replay and caller-verified hosting.
 * Cache chain commitments only. Local admission may change on every attempt. */
export class HostingNamespaceResolver {
  private readonly commitments = new Map<string, string>();

  async resolve(cgId: string, namespace: string, context: HostingContext, signal?: AbortSignal):
    Promise<NamespaceProof | { kind: 'conflict' | 'different-slot' | 'unavailable'; message: string }> {
    const conflict = (message: string) => ({ kind: 'conflict' as const, message });
    const bindingKey = `${namespace}\0${cgId}`;
    const cached = this.commitments.get(bindingKey);
    if (cached) return { source: 'chain', commitment: cached };
    const row = context.subscription();
    if (row?.onChainId === cgId && (row.coreHosted === true || row.subscribed === true)) {
      return { source: 'local' };
    }
    let committed: string | null = null;
    const readNameHash = context.chain.getContextGraphNameHash;
    if (typeof readNameHash === 'function') {
      try {
        committed = await withRpcRequestContext(
          { admissionPriority: 'authority', ...(signal ? { signal } : {}) },
          () => readNameHash.call(context.chain, BigInt(cgId)),
        );
      } catch {
        return {
          kind: 'unavailable',
          message: 'the on-chain name of the context graph could not be read',
        };
      }
    }
    signal?.throwIfAborted();
    if (typeof committed === 'string') {
      if (committed.toLowerCase() === context.nameCommitment()) {
        const commitment = committed.toLowerCase();
        this.commitments.set(bindingKey, commitment);
        return { source: 'chain', commitment };
      }
      return conflict(`SWM graph id "${namespace}" is not the on-chain name of context graph ${cgId}`);
    }
    let local: string | null = row?.onChainId ?? null;
    if (local === null) {
      local = await context.readLocal(signal).catch(() => null);
      signal?.throwIfAborted();
    }
    if (local === cgId) return { source: 'local' };
    if (local !== null) {
      return { kind: 'different-slot', message: `SWM graph id "${namespace}" is bound to context graph ${local} on this core, not ${cgId}` };
    }
    // Nothing contradicts the name yet: a brand-new graph's registration may
    // not be visible here. Retryable, not final.
    return {
      kind: 'unavailable',
      message: `the on-chain name of context graph ${cgId} cannot be confirmed yet`,
    };
  }
}
