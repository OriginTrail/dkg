/**
 * A node that joins graphs while everything it asks the chain goes through one
 * request budget.
 *
 * Real: the budget (`RpcRequestGovernor`), the adapter's shared requests, the
 * subscription rows, the dispatcher, and the passes with their look at every
 * asset. Played: the chain's answers, and the peer, which has every asset at
 * once and lets the node make the requests with which it checks them.
 */
import { ethers } from 'ethers';
import { activeRpcRequestContext, type ChainAdapter, type RpcRequestGovernorClock } from '@origintrail-official/dkg-chain';
import { buildReconciledKnowledgeAssetUal } from '../../src/ka-identity.js';
import type { OrdinalOutcome } from '../../src/chain-reconciler.js';
import type { VmReconcileSchedulingRuntime } from '../../src/vm-reconcile-dispatcher.js';
import type { VmRecoveryStreamSetbackPolicy } from '../../src/vm-recovery-stream-setback-policy.js';
import { exactAssetUalsForSelection, type ExactAssetSelection } from '../../src/sync/exact-assets.js';
import { RpcRequestGovernor } from '../../../chain/src/rpc-request-governor.js';
import { withGroupedContractReads, withRpcRequestContext } from '../../../chain/src/rpc-request-transport.js';
import { makeAdapter } from '../../../chain/test/fixtures/request-counting-adapter.js';
import { openStoreCalls } from './open-store-calls.js';
import { createVmRecoveryHostHarness } from './vm-recovery-host.js';

const CORE = '12D3KooWBudgetedJoinCore';

/**
 * The agent asks through the built chain package, and the adapter and the budget
 * here are its sources: two copies, each with a request context of its own. This
 * carries the context of the agent's read over to theirs.
 */
const asAsked = <T>(read: () => T): T => withRpcRequestContext(activeRpcRequestContext(), read);

export interface SimulatedClock extends RpcRequestGovernorClock {
  /** Time doesn't pass either while these calls are open. */
  waitFor(calls: () => number): void;
  /** End the clock; its waits then never fire. */
  stop(): void;
}

/**
 * Time passes only while the whole node waits for its budget: the next wait
 * ends once the event loop has been quiet for a moment. What a run measures is
 * the waiting, whatever machine it runs on.
 */
export function budgetClock(startupDelay: number): SimulatedClock {
  const waits = new Map<number, { at: number; run: () => void }>();
  let now = 0;
  let last = 0;
  let looking: ReturnType<typeof setTimeout> | undefined;
  let open = () => 0;
  const look = () => {
    clearTimeout(looking);
    if (waits.size > 0) {
      looking = setTimeout(() => {
        if (open() > 0) { look(); return; }
        const [id, wait] = [...waits].sort((a, b) => a[1].at - b[1].at)[0]!;
        waits.delete(id);
        now = Math.max(now, wait.at);
        wait.run();
        look();
      }, 12);
    }
  };
  return {
    now: () => now,
    random: () => startupDelay,
    setTimeout(run, delayMs) {
      waits.set(last += 1, { at: now + delayMs, run });
      look();
      return last as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id) { waits.delete(id as unknown as number); },
    waitFor(calls) { open = calls; },
    stop() { clearTimeout(looking); waits.clear(); },
  };
}

interface Seams {
  setContextGraphSubscription(id: string, row: Record<string, unknown>, options: { persist: boolean }): unknown;
  applyOnChainContextGraphObservation(observation: Record<string, unknown>, options: { source: 'event' }): unknown;
  requestVmReconcilePassAtSubscribe(id: string): boolean;
  requestVmReconcilePassAfterSubscribe(id: string): boolean;
  ensureVmReconcileScheduling(): VmReconcileSchedulingRuntime<unknown>;
  scheduleVmReconcileSweep(): void;
  readonly vmReconcileStreamSetbackPolicy: VmRecoveryStreamSetbackPolicy;
  startVmRefreshWorker: () => void;
  healStrandedScopedKCs: () => Promise<undefined>;
  reconcileChainOrdinal(...args: unknown[]): Promise<OrdinalOutcome>;
  syncExactKnowledgeAssetsFromPeerDetailed(...args: unknown[]): Promise<unknown>;
  log: Record<'info' | 'warn' | 'debug', (context: unknown, message: string) => void>;
}

export async function budgetedNode(options: {
  readonly clock: SimulatedClock;
  /** Peers answer without the assets asked for, until `peerIsReady`. */
  readonly peerIsEmpty?: boolean;
  /** How long the chain takes for an answer. */
  readonly answerMs?: number;
}) {
  const h = await createVmRecoveryHostHarness({
    name: 'BudgetedJoin', localCgId: 'budgeted-join', peers: [CORE], targetCount: 0,
    targetForOrdinal: () => { throw new Error('unused'); }, onFetch: () => 'found',
  });
  const node = h.agent as unknown as Seams;
  const { clock } = options;
  clock.waitFor(openStoreCalls(h.agent.store));
  let peerIsEmpty = options.peerIsEmpty === true;
  const governor = new RpcRequestGovernor(undefined, { clock });
  const evm = makeAdapter();
  const wire = evm.adapter as unknown as {
    readProvider(label: string, fn: (provider: unknown) => Promise<unknown>): Promise<unknown>;
    rpcFailover: { readContract(...args: unknown[]): Promise<unknown> };
  };
  const { readProvider } = wire;
  const { readContract } = wire.rpcFailover;
  const sent = async () => {
    await governor.acquireActiveRequest();
    if (options.answerMs) await new Promise<void>((resolve) => { clock.setTimeout(resolve, options.answerMs!); });
  };
  wire.readProvider = async (...args) => { await sent(); return readProvider(...args); };
  wire.rpcFailover.readContract = async (...args) => { await sent(); return readContract(...args); };
  /** One request that is not shared with others. */
  const request = (label: string) => wire.readProvider(label, async () => undefined);

  const graphs = new Map<string, { readonly id: string; readonly assets: number }>();
  const held = new Set<string>();
  const assetStorage = await h.chainAdapter.getDKGKnowledgeAssetsAddress();
  const kaIdOf = (cg: bigint, ordinal: bigint) => cg * 100_000n + ordinal;

  const chain = h.chainAdapter as ChainAdapter;
  chain.getBlockNumber = () => asAsked(async () => { await request('head'); return 1_000; });
  chain.getContextGraphKCCount = (cg) => asAsked(async () => {
    await request('count');
    return BigInt(graphs.get(cg.toString())!.assets);
  });
  chain.getContextGraphKCAt = (cg, ordinal) => asAsked(async () => {
    await evm.adapter.getContextGraphKCAt(cg, ordinal);
    return kaIdOf(cg, ordinal);
  });
  chain.getContextGraphLiveAuthority = () => asAsked(async () => {
    await request('authority block');
    await request('authority');
    return { active: true, accessPolicy: 0, participantAgents: [] };
  });
  chain.getKnowledgeAssetUpdateContext = (kaId) => asAsked(() => evm.adapter.getKnowledgeAssetUpdateContext(kaId));

  node.startVmRefreshWorker = () => undefined;
  node.healStrandedScopedKCs = async () => undefined;
  const messages: string[] = [];
  for (const level of ['info', 'warn', 'debug'] as const) {
    node.log[level] = (_context, message) => { messages.push(message); };
  }

  const look = (Object.getPrototypeOf(h.agent) as Seams).reconcileChainOrdinal;
  node.reconcileChainOrdinal = async (...args) => {
    const outcome = await look.apply(h.agent, args);
    if (outcome.status !== 'pending' || outcome.recovery === undefined || !held.has(outcome.recovery.ual)) return outcome;
    const kaId = BigInt(outcome.recovery.kaId);
    await asAsked(() => Promise.all([
      evm.adapter.getLatestMerkleRoot(kaId), evm.adapter.getLatestMerkleRootPublisher(kaId),
    ]));
    return { status: 'reconciled', blockNumber: 100 };
  };
  const fetched: { readonly graph: string; readonly assets: number }[] = [];
  const arrivals: { readonly graph: string; readonly at: number }[] = [];
  node.syncExactKnowledgeAssetsFromPeerDetailed = async (_peer, graph, selection, exchange) => {
    const asked = selection as readonly string[] | ExactAssetSelection;
    const uals = 'kind' in asked ? exactAssetUalsForSelection(asked) : asked;
    (exchange as { onWorkStarted?: () => void } | undefined)?.onWorkStarted?.();
    fetched.push({ graph: graph as string, assets: uals.length });
    const found = !peerIsEmpty;
    if (found) {
      await asAsked(async () => {
        await withGroupedContractReads(() => Promise.all(uals.map((_, i) => evm.adapter.getLatestMerkleRoot(BigInt(i + 1)))));
        await request('signed version');
        await request('signed version block');
      });
      for (const ual of uals) {
        held.add(ual);
        arrivals.push({ graph: graph as string, at: clock.now() });
      }
    }
    return {
      admission: 'work-started', disposition: found ? 'found' : 'incomplete',
      result: { fetchedDataTriples: found ? uals.length : 0, fetchedMetaTriples: found ? uals.length : 0,
        insertedTriples: found ? uals.length : 0, failedPeers: found ? 0 : 1, failedPhases: 0, deferredBackpressure: 0 },
    };
  };
  const runtime = node.ensureVmReconcileScheduling();
  const nameHash = (name: string) => ethers.keccak256(ethers.toUtf8Bytes(name));

  return {
    clock, governor, fetched, arrivals, messages, runtime,
    /** Every request the node sent so far. */
    requests: () => evm.requests.length,
    labels: () => evm.requests,
    has: (name: string) => arrivals.filter((arrival) => arrival.graph === name).length,
    /** Other background work that is due when a node starts. */
    startReads: (count: number) => Promise.all(Array.from({ length: count }, () => (
      withRpcRequestContext({ requestClass: 'background' }, () => request('start')).then(() => undefined)
    ))),
    /** A graph the node has subscribed to before, and holds. */
    holds(name: string, id: string, assets: number): void {
      graphs.set(id, { id, assets });
      for (let ordinal = 0n; ordinal < BigInt(assets); ordinal += 1n) {
        held.add(buildReconciledKnowledgeAssetUal(chain.chainId, assetStorage, kaIdOf(BigInt(id), ordinal)));
      }
      node.setContextGraphSubscription(name, { subscribed: true, synced: true, syncMode: 'always-on', onChainId: id,
        onChainHash: nameHash(name) }, { persist: false });
    },
    /** What a user's subscribe leaves behind: the graph's row with its id, and the wish for a pass. */
    join(name: string, id: string, assets: number): void {
      graphs.set(id, { id, assets });
      node.setContextGraphSubscription(name, { subscribed: true, synced: false, syncMode: 'always-on', onChainId: id },
        { persist: false });
      node.requestVmReconcilePassAtSubscribe(name);
    },
    /** The catch-up of the subscribe is over. */
    catchupOver: (name: string) => node.requestVmReconcilePassAfterSubscribe(name),
    /** From now on the peer has every asset. */
    peerIsReady(): void { peerIsEmpty = false; },
    peerPauses: { peerId: CORE, policy: node.vmReconcileStreamSetbackPolicy },
    /** The scan of the chain comes to the graph's registration. */
    foundOnChain(name: string, id: string): void {
      node.applyOnChainContextGraphObservation({ contextGraphId: id, owner: ethers.ZeroAddress, accessPolicy: 0,
        publishPolicy: 1, nameHash: nameHash(name), observedAtBlock: 5 }, { source: 'event' });
    },
    sweep: () => node.scheduleVmReconcileSweep(),
    /** Foreground work that never pauses for long: `perSecond` requests, evenly spread. */
    keepBusy(perSecond: number): void {
      const next = () => {
        void withRpcRequestContext({ requestClass: 'foreground' }, () => request('publish')).catch(() => undefined);
        clock.setTimeout(next, 1_000 / perSecond);
      };
      next();
    },
    /** The requests of a publish: `together` at once, then `inARow` one after the other. Its duration. */
    async publish(together: number, inARow: number): Promise<number> {
      const startedAt = clock.now();
      const foreground = () => withRpcRequestContext({ requestClass: 'foreground' }, () => request('publish'));
      await Promise.all(Array.from({ length: together }, foreground));
      for (let i = 0; i < inARow; i += 1) await foreground();
      return clock.now() - startedAt;
    },
    /** Wait, in event-loop turns, for something that the clock's own progress brings about. */
    async until(done: () => boolean, what: string): Promise<void> {
      const deadline = performance.now() + 120_000;
      while (!done()) {
        if (performance.now() > deadline) throw new Error(`${what} did not happen`);
        await new Promise((resolve) => { setTimeout(resolve, 5); });
      }
    },
    async close(): Promise<void> {
      await runtime.close();
      clock.stop();
      await h.agent.stop();
    },
  };

}
