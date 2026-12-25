// SPDX-License-Identifier: Apache-2.0
import { vi } from 'vitest';
import { ChainRpcTransportError, type ChainAdapter, type ContextGraphLiveAuthority } from '@origintrail-official/dkg-chain';
import type { VmReconcileSchedulingRuntime } from '../../src/vm-reconcile-dispatcher.js';
import type { ContextGraphReconcileResult } from '../../src/vm-reconcile-service.js';
import { createVmRecoveryHostHarness, type VmRecoveryFetchAnswer } from './vm-recovery-host.js';

const CORE = '12D3KooWLocalRpcRefusalCore';
const localCgId = '0x0000000000000000000000000000000000000001/local-rpc-refusal';
/** The wait's delay after an attempt that was refused. */
const RETRY_MS = 2_500;
/** What the transport raises when a read's deadline ran out in the node's own RPC queue. */
function notSent(read: string): ChainRpcTransportError {
  return new ChainRpcTransportError(
    'RPC_REQUEST_GOVERNOR_QUEUE_FULL',
    `${read} via RPC #1 waited 4000ms for local RPC admission and was not sent`,
  );
}
/** The chain answered: the call reverted. Final for the pass, not a missing answer. */
const reverted = (): Error => Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION' });

type Step<T> = () => T | Promise<T>;
/** A read that takes the next step of its script each time; the last step repeats. */
function scripted<TArgs extends unknown[], T>(...script: Step<T>[]) {
  let next = 0;
  return vi.fn(async (..._args: TArgs): Promise<T> => script[Math.min(next++, script.length - 1)]!());
}
/** The private host seams these tests reach. Everything else is the agent's own. */
interface HostSeams {
  subscribedContextGraphs: Map<string, unknown>;
  startVmRefreshWorker: () => void;
  healStrandedScopedKCs: () => Promise<undefined>;
  reconcileChainOrdinal?: (
    localCgId: string, onChainCgId: bigint, ordinal: number, ...rest: unknown[]
  ) => Promise<unknown>;
  log: Record<'info' | 'debug' | 'warn', (context: unknown, message: string) => void>;
  ensureVmReconcileScheduling(): VmReconcileSchedulingRuntime<ContextGraphReconcileResult>;
}

/**
 * A subscribed, bound public graph whose read-authority check answers. The
 * graph has `assets` registered assets; the count, head and ordinal reads are
 * the caller's scripts. With an `ordinal` script the agent's own ordinal
 * resolution runs, except for the ordinals in `settled`: those reconcile at
 * once, since promoting an asset needs a store and peers these tests leave out.
 */
async function subscribedHost(reads: {
  count: ReturnType<typeof scripted<[bigint], bigint>>;
  head?: ReturnType<typeof scripted<[], number>>;
  ordinal?: (contextGraphId: bigint, index: bigint) => Promise<bigint>;
  assets?: number;
  fetch?: (requested: string[]) => VmRecoveryFetchAnswer;
  settled?: ReadonlySet<number>;
}) {
  const h = await createVmRecoveryHostHarness({
    name: 'VmLocalRpcRefusal', localCgId, peers: [CORE], targetCount: reads.assets ?? 0,
    targetForOrdinal: (ordinal) => ({
      localCgId, onChainCgId: '1', ordinal, reason: 'no-swm' as const,
      kaId: String(ordinal), merkleRoot: `root-${ordinal}`,
      ual: `did:dkg:mock:31337/0x0000000000000000000000000000000000000001/${ordinal}`,
    }),
    onFetch: (_, targets) => reads.fetch?.(targets.map(target => target.ual)) ?? 'found',
  });
  const seams = h.agent as unknown as HostSeams;
  seams.subscribedContextGraphs.set(localCgId, {
    subscribed: true, synced: false, syncMode: 'always-on', onChainId: h.contextGraphId.toString(),
  });
  const authority = vi.fn(async (): Promise<ContextGraphLiveAuthority> => (
    { active: true, accessPolicy: 0, participantAgents: [] }
  ));
  const chain: ChainAdapter = h.chainAdapter;
  chain.getContextGraphLiveAuthority = authority;
  chain.getContextGraphKCCount = reads.count;
  chain.getBlockNumber = reads.head ?? scripted<[], number>(() => 100);
  const ordinal = reads.ordinal ? vi.fn(reads.ordinal) : undefined;
  /** Every ordinal a pass visited, settled or not, in the order they were visited. */
  const visited: number[] = [];
  if (ordinal) {
    chain.getContextGraphKCAt = ordinal;
    // Drop the harness stand-in: the method is the agent's own again.
    delete seams.reconcileChainOrdinal;
    const resolveOrdinal = seams.reconcileChainOrdinal!;
    seams.reconcileChainOrdinal = (cgId, onChainCgId, index, ...rest) => {
      visited.push(index);
      return reads.settled?.has(index)
        ? Promise.resolve({ status: 'reconciled', blockNumber: 100 })
        : resolveOrdinal.call(h.agent, cgId, onChainCgId, index, ...rest);
    };
  }
  // Work beside and after the slice that these tests do not look at.
  seams.startVmRefreshWorker = () => undefined;
  const heal = vi.fn(async () => undefined);
  seams.healStrandedScopedKCs = heal;

  const info = vi.spyOn(seams.log, 'info');
  const debug = vi.spyOn(seams.log, 'debug');
  const warn = vi.spyOn(seams.log, 'warn');
  const messages = (spy: typeof info): string[] => spy.mock.calls
    .map(([, message]) => String(message))
    .filter((message) => message.startsWith('VM reconcile for'));
  const runtime = seams.ensureVmReconcileScheduling();
  return {
    h, seams, runtime, authority, heal, count: reads.count, head: reads.head, ordinal, visited,
    logged: { info: () => messages(info), debug: () => messages(debug), warn: () => messages(warn) },
    async close() {
      await runtime.close();
      vi.useRealTimers();
      await h.agent.stop();
    },
  };
}

function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
}

export { CORE, localCgId, RETRY_MS, notSent, reverted, scripted, subscribedHost, useFakeClock, type Step };
