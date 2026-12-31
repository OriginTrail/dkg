/**
 * Where a VM reconcile pass gets its read authority from: the node's own index
 * of the chain may allow the pass, only the chain's current state refuses it.
 *
 * The first part scripts the read. The second runs the production gate, pass
 * and dispatcher over a scripted index and chain, and counts the chain reads.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ChainRpcTransportError,
  type ContextGraphAuthorityProjectionServedEvidence,
  type ContextGraphAuthoritySnapshot,
  type ContextGraphLiveAuthority,
} from '@origintrail-official/dkg-chain';
import {
  unavailableContextGraphReadAuthorityDecision,
  type ContextGraphReadAuthorityDecision,
} from '../src/context-graph-read-authority.js';
import { ContextGraphNotFoundError } from '../src/dkg-agent-types.js';
import {
  resolveVmReconcileReadAuthority,
  VmReconcileReadAuthorityUnansweredError,
  type VmReconcileReadAuthorityRead,
} from '../src/internal/vm-reconcile-read-authority.js';
import type { VmReconcileSchedulingRuntime } from '../src/vm-reconcile-dispatcher.js';
import { VmReconcileQueueClosedError, type ContextGraphReconcileResult } from '../src/vm-reconcile-service.js';
import { createVmRecoveryHostHarness } from './_helpers/vm-recovery-host.js';

type IndexReader = Parameters<typeof resolveVmReconcileReadAuthority>[0];

const withIndex = {
  contextGraphAuthorityIndexRevisionReader: { readContextGraphAuthorityIndexSnapshots: async () => new Map() },
} as unknown as IndexReader;

const allowed: ContextGraphReadAuthorityDecision = {
  outcome: 'allowed', source: 'registered-chain', reason: 'chain-participant',
  grantScope: 'node', metadataBootstrap: 'eligible',
};
const denied: ContextGraphReadAuthorityDecision = {
  outcome: 'denied', source: 'registered-chain', reason: 'agent-not-in-chain-roster',
  grantScope: 'none', metadataBootstrap: 'forbidden',
};
const unanswered = unavailableContextGraphReadAuthorityDecision(
  'registered-chain', 'chain-access-policy-timeout', 'chain',
);

/** Answers the index's question and the chain's question with a fixed decision each. */
function scriptedRead(answers: { index: ContextGraphReadAuthorityDecision; chain: ContextGraphReadAuthorityDecision }) {
  const asked: string[] = [];
  const read: VmReconcileReadAuthorityRead = async ({ authorityReadMode, onReadAuthorityDecision }) => {
    asked.push(authorityReadMode ?? 'live-current');
    const decision = authorityReadMode === undefined ? answers.chain : answers.index;
    onReadAuthorityDecision(decision);
    return decision.outcome === 'allowed';
  };
  return { read, asked };
}

describe('resolveVmReconcileReadAuthority', () => {
  it('takes a yes from the index without asking the chain', async () => {
    const { read, asked } = scriptedRead({ index: allowed, chain: denied });
    await expect(resolveVmReconcileReadAuthority(withIndex, read)).resolves
      .toEqual({ allowed: true, decision: allowed });
    expect(asked).toEqual(['finalized-index-or-live']);
  });

  it.each([
    ['allows a member the index does not know yet', allowed, true],
    ['refuses what the chain refuses too', denied, false],
  ])('lets the chain decide after a no from the index: %s', async (_name, chain, expected) => {
    const { read, asked } = scriptedRead({ index: denied, chain });
    await expect(resolveVmReconcileReadAuthority(withIndex, read)).resolves
      .toEqual({ allowed: expected, decision: chain });
    expect(asked).toEqual(['finalized-index-or-live', 'live-current']);
  });

  it('reports a missing answer at once instead of asking the chain a second time', async () => {
    const { read, asked } = scriptedRead({ index: unanswered, chain: allowed });
    await expect(resolveVmReconcileReadAuthority(withIndex, read)).resolves
      .toEqual({ allowed: false, decision: unanswered });
    expect(asked).toEqual(['finalized-index-or-live']);
  });

  it('asks nothing more for a pass that ended while the index was read', async () => {
    const { read, asked } = scriptedRead({ index: denied, chain: allowed });
    await expect(resolveVmReconcileReadAuthority(withIndex, read, AbortSignal.abort())).resolves
      .toEqual({ allowed: false, decision: denied });
    expect(asked).toEqual(['finalized-index-or-live']);
  });

  it.each([
    ['no index', {}],
    ['an index without snapshots', { contextGraphAuthorityIndexRevisionReader: {} }],
  ])('asks only the chain on an adapter with %s', async (_name, chain) => {
    const { read, asked } = scriptedRead({ index: denied, chain: allowed });
    await expect(resolveVmReconcileReadAuthority(chain as unknown as IndexReader, read)).resolves
      .toEqual({ allowed: true, decision: allowed });
    expect(asked).toEqual(['live-current']);
  });

  it('returns the answer of a host that reports no decision', async () => {
    await expect(resolveVmReconcileReadAuthority(withIndex, async () => true)).resolves.toEqual({ allowed: true });
    await expect(resolveVmReconcileReadAuthority(withIndex, async () => false)).resolves.toEqual({ allowed: false });
  });
});

const localCgId = '0x0000000000000000000000000000000000000001/read-authority-index';
const OWNER = `0x${'22'.repeat(20)}`;

interface IndexView {
  readonly snapshot?: Partial<ContextGraphAuthoritySnapshot>;
  readonly served?: ContextGraphAuthorityProjectionServedEvidence;
}

/** A subscribed, bound graph whose index and chain answers a test sets, over the production gate. */
async function subscribedHost() {
  const h = await createVmRecoveryHostHarness({
    name: 'VmReadAuthorityIndex', localCgId, peers: [], targetCount: 0,
    targetForOrdinal: () => { throw new Error('no target in these tests'); },
    onFetch: () => 'found',
  });
  // The one cast exposes private host seams. The gate, the read authority
  // behind it and the dispatcher stay production code.
  const internals = h.agent as any;
  internals.subscribedContextGraphs.set(localCgId, {
    subscribed: true, synced: false, syncMode: 'always-on', onChainId: h.contextGraphId.toString(),
  });
  const { agentAddress: member } = await h.agent.registerAgent('Read-authority member');
  const nameHash: string = h.agent.contextGraphNameCommitment(localCgId);

  let index: IndexView = {};
  const indexReads = vi.fn(async (
    ids: readonly string[],
    options?: {
      signal?: AbortSignal;
      onContextGraphAuthorityProjectionServed?: (e: ContextGraphAuthorityProjectionServedEvidence) => void;
    },
  ) => {
    options?.onContextGraphAuthorityProjectionServed?.(index.served ?? { source: 'log', ageMs: 4_000 });
    if (index.snapshot === undefined) return new Map();
    return new Map(ids.map((id) => [id, {
      chainId: '20430', governanceContract: `0x${'11'.repeat(20)}`, contextGraphId: id, owner: OWNER,
      active: true, accessPolicy: 0, publishPolicy: 0, publishAuthority: OWNER, publishAuthorityAccountId: '0',
      participantAgents: [], nameHash, ownershipEra: '1', policyVersion: '1', rosterVersion: '1',
      sourceBlockNumber: '100', sourceBlockHash: `0x${'33'.repeat(32)}`, ...index.snapshot,
    }]));
  });
  Reflect.set(h.chainAdapter, 'contextGraphAuthorityIndexRevisionReader', {
    readContextGraphAuthorityIndexSnapshots: indexReads,
    readContextGraphAuthorityIndexRevisions: async () => new Map(),
    whenIdle: async () => undefined,
  });

  let live: () => Promise<ContextGraphLiveAuthority | null> = async () => {
    throw new Error('this test expects no chain read');
  };
  const liveReads = vi.fn(() => live());
  h.chainAdapter.getContextGraphLiveAuthority = liveReads;

  const passesPastGate = vi.fn();
  internals.startVmRefreshWorker = () => undefined;
  internals.emitVmReconcileTelemetry = () => undefined;
  internals.healStrandedScopedKCs = async () => undefined;
  internals.toContextGraphReconcileResult = () => ({ status: 'current' });
  internals.createVmReconcileDeps = () => {
    passesPastGate();
    return {
      getKCCount: async () => 0,
      getHeadBlock: async () => 100,
      reconcileOrdinal: async () => ({ status: 'reconciled', blockNumber: 100 }),
      recoverPendingOrdinals: async () => ({ recovered: 0 }),
      persistWatermark: () => undefined,
      confirmationDepth: 0,
      maxOrdinalsPerPass: 10,
      log: () => undefined,
    };
  };
  const runtime: VmReconcileSchedulingRuntime<ContextGraphReconcileResult> = internals.ensureVmReconcileScheduling();
  return {
    member, indexReads, liveReads, passesPastGate, runtime,
    setIndex: (view: IndexView) => { index = view; },
    setLive: (authority: ContextGraphLiveAuthority) => { live = async () => authority; },
    failLive: () => {
      live = () => Promise.reject(new ChainRpcTransportError(
        'RPC_REQUEST_GOVERNOR_QUEUE_FULL', 'waited 1000ms for local RPC admission and was not sent',
      ));
    },
    pass: () => runtime.triggerManual(localCgId).then(() => 'ran' as const, (error: unknown) => error),
    resolveTarget: (signal?: AbortSignal) => internals
      .resolveVmReconcileTarget(localCgId, () => !signal?.aborted, signal)
      .then(() => 'allowed' as const, (error: unknown) => error),
    async close() {
      await runtime.close();
      await h.agent.stop();
    },
  };
}

describe('a VM reconcile pass on a node with a chain index', () => {
  it('makes no chain read for its authority while the index allows it', async () => {
    const host = await subscribedHost();
    try {
      host.setIndex({ snapshot: { accessPolicy: 0 } });
      for (let pass = 0; pass < 20; pass += 1) expect(await host.pass()).toBe('ran');

      host.setIndex({ snapshot: { accessPolicy: 1, participantAgents: [host.member.toLowerCase()] } });
      for (let pass = 0; pass < 20; pass += 1) expect(await host.pass()).toBe('ran');

      expect(host.passesPastGate).toHaveBeenCalledTimes(40);
      expect(host.indexReads).toHaveBeenCalledTimes(40);
      expect(host.liveReads).not.toHaveBeenCalled();
    } finally {
      await host.close();
    }
  });

  it('runs for a member the chain knows and the index does not know yet', async () => {
    const host = await subscribedHost();
    try {
      host.setIndex({ snapshot: { accessPolicy: 1, participantAgents: [OWNER] } });
      host.setLive({ active: true, accessPolicy: 1, participantAgents: [OWNER, host.member] });
      expect(await host.pass()).toBe('ran');
      expect(host.liveReads).toHaveBeenCalledTimes(1);
    } finally {
      await host.close();
    }
  });

  it('is refused when the index and the chain agree that the member is gone', async () => {
    const host = await subscribedHost();
    try {
      host.setIndex({ snapshot: { accessPolicy: 1, participantAgents: [OWNER] } });
      host.setLive({ active: true, accessPolicy: 1, participantAgents: [OWNER] });
      const refusal = await host.resolveTarget();
      expect(refusal).toBeInstanceOf(ContextGraphNotFoundError);
      expect(refusal).not.toBeInstanceOf(VmReconcileReadAuthorityUnansweredError);
      expect(host.liveReads).toHaveBeenCalledTimes(1);
    } finally {
      await host.close();
    }
  });

  it.each<[string, (member: string) => IndexView]>([
    ['holds no record of the graph', () => ({})],
    ['has the graph as deactivated', () => ({ snapshot: { active: false } })],
    ['has the graph under another name', () => ({ snapshot: { nameHash: `0x${'44'.repeat(32)}` } })],
    ['could not refresh a private roster', (member) => ({
      snapshot: { accessPolicy: 1, participantAgents: [member.toLowerCase()] },
      served: { source: 'stale-cache', ageMs: 60_000 },
    })],
  ])('reads the chain once when the index %s', async (_name, view) => {
    const host = await subscribedHost();
    try {
      host.setIndex(view(host.member));
      host.setLive({ active: true, accessPolicy: 1, participantAgents: [host.member] });
      expect(await host.pass()).toBe('ran');
      expect(host.liveReads).toHaveBeenCalledTimes(1);

      // No answer from either: said once, and not asked twice.
      host.failLive();
      expect(await host.resolveTarget()).toBeInstanceOf(VmReconcileReadAuthorityUnansweredError);
      expect(host.liveReads).toHaveBeenCalledTimes(2);
    } finally {
      await host.close();
    }
  });

  it('leaves the chain alone when the pass ends while the index is being read', async () => {
    const host = await subscribedHost();
    const ended = new AbortController();
    host.setLive({ active: true, accessPolicy: 0, participantAgents: [] });
    host.indexReads.mockImplementationOnce(async () => {
      ended.abort(new Error('node stopping'));
      return new Map();
    });
    try {
      expect(await host.resolveTarget(ended.signal)).toBeInstanceOf(VmReconcileQueueClosedError);
    } finally {
      // Waits for the check that the ended pass left behind.
      await host.close();
    }
    expect(host.indexReads).toHaveBeenCalledTimes(1);
    expect(host.liveReads).not.toHaveBeenCalled();
  });
});
