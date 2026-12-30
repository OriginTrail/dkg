// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { keccak256, toUtf8Bytes } from 'ethers';
import {
  MockChainAdapter,
  type ContextGraphEventLogReadAuthority,
  type ContextGraphLiveAuthority,
} from '@origintrail-official/dkg-chain';
import { QueryAccessDeniedError } from '@origintrail-official/dkg-core';
import { DKGAgent } from '../src/index.js';
import type { AgentQueryOptions } from '../src/agent-query-options.js';
import {
  resolveQueryOnChainAccessPolicyState,
  type AcceptsEventLogRoster,
} from '../src/internal/context-graph-authority/event-log-access-policy.js';
import type { FinalizedOnChainAccessPolicyDependencies } from
  '../src/internal/context-graph-authority/finalized-context-graph-access-policy.js';

const GRAPH = 'event-log-query';
const NAME = keccak256(toUtf8Bytes(GRAPH));
const MEMBER = `0x${'44'.repeat(20)}`;
const OUTSIDER = `0x${'55'.repeat(20)}`;
const logged = (patch: Partial<ContextGraphEventLogReadAuthority> = {}): ContextGraphEventLogReadAuthority => ({
  contextGraphId: '7', nameHash: NAME, active: true, accessPolicy: 0, participantAgents: [], ...patch,
});

function dependencies(answer: ContextGraphEventLogReadAuthority | undefined | Error) {
  const fromLog = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const value: FinalizedOnChainAccessPolicyDependencies = {
    indexReader: {
      peekFinalizedContextGraphAuthoritySnapshotsByNameHashes: vi.fn(async () => undefined),
      readContextGraphReadAuthorityFromEventLog: fromLog,
      readContextGraphAuthorityIndexSnapshots: vi.fn(async () => new Map()),
      readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
      whenIdle: async () => {},
    },
    authorityReads: { runForeground: vi.fn(async () => { throw new Error('not for a query'); }) },
    readSnapshot: vi.fn(async () => ({ kind: 'unsupported' as const })),
    requestTimeoutMs: 2_000, expectedNameHash: () => NAME,
  };
  return { value, fromLog };
}
const letsIn: AcceptsEventLogRoster = (roster) => roster.includes(MEMBER);

describe('the event log behind a query\'s finalized access policy', () => {
  it('lets a public graph and a listed caller in', async () => {
    const open = dependencies(logged());
    await expect(resolveQueryOnChainAccessPolicyState(open.value, 7n, { readMode: 'finalized-index', acceptsEventLogRoster: letsIn }))
      .resolves.toEqual({ kind: 'available', accessPolicy: 0, fromEventLog: true });
    const closed = dependencies(logged({ accessPolicy: 1, participantAgents: [MEMBER] }));
    await expect(resolveQueryOnChainAccessPolicyState(closed.value, 7n, { readMode: 'finalized-index', acceptsEventLogRoster: letsIn }))
      .resolves.toEqual({ kind: 'available', accessPolicy: 1, participantAgents: [MEMBER], fromEventLog: true });
  });

  it.each([
    ['no answer', undefined],
    ['a failed read', new Error('store closed')],
    ['a switched-off graph', logged({ active: false })],
    ['another graph', logged({ contextGraphId: '8' })],
    ['another name', logged({ nameHash: `0x${'cd'.repeat(32)}` })],
    ['a caller who is not listed', logged({ accessPolicy: 1, participantAgents: [OUTSIDER] })],
    ['an unknown policy', logged({ accessPolicy: 9 as 0 })],
  ] as const)('leaves %s to the current-state read', async (_name, answer) => {
    const f = dependencies(answer);
    await expect(resolveQueryOnChainAccessPolicyState(f.value, 7n, { readMode: 'finalized-index', acceptsEventLogRoster: letsIn }))
      .resolves.toBeUndefined();
    expect(f.fromLog).toHaveBeenCalledOnce();
  });

  it.each([
    ['nobody asked for it', { readMode: 'finalized-index' as const }],
    ['a host or sync read asks', { readMode: 'finalized-index-or-live' as const, acceptsEventLogRoster: letsIn }],
    ['the current members are needed', { readMode: 'finalized-index' as const, acceptsEventLogRoster: letsIn, requireLiveRosterForPrivate: true }],
  ])('is not read when %s', async (_name, options) => {
    const f = dependencies(logged());
    await expect(resolveQueryOnChainAccessPolicyState(f.value, 7n, options)).resolves.toBeUndefined();
    expect(f.fromLog).not.toHaveBeenCalled();
  });

  it('is not read for a graph that was asked for by its number', async () => {
    const f = dependencies(logged());
    await expect(resolveQueryOnChainAccessPolicyState({ ...f.value, expectedNameHash: () => undefined }, 7n, {
      readMode: 'finalized-index', acceptsEventLogRoster: letsIn,
    })).resolves.toBeUndefined();
    expect(f.fromLog).not.toHaveBeenCalled();
  });
});

async function withAgent(
  fromLog: ContextGraphEventLogReadAuthority | undefined,
  onChain: ContextGraphLiveAuthority,
  run: (f: {
    agent: DKGAgent;
    readLog: ReturnType<typeof vi.fn>;
    chainRequest: ReturnType<typeof vi.spyOn>;
    query: (options?: AgentQueryOptions) => Promise<unknown>;
    keptRoster: () => readonly string[] | undefined;
  }) => Promise<void>,
): Promise<void> {
  const chain = new MockChainAdapter();
  const readLog = vi.fn(async () => fromLog);
  Reflect.set(chain, 'contextGraphAuthorityIndexRevisionReader', {
    peekFinalizedContextGraphAuthoritySnapshotsByNameHashes: async () => undefined,
    readContextGraphReadAuthorityFromEventLog: readLog,
    readContextGraphAuthorityIndexSnapshots: async () => { throw new Error('a query does not refresh the index'); },
    readContextGraphAuthorityIndexRevisions: async () => new Map(),
    whenIdle: async () => {},
  });
  const chainRequest = vi.spyOn(chain, 'getContextGraphLiveAuthority').mockResolvedValue(onChain);
  const agent = await DKGAgent.create({ name: 'EventLogQuery', chainAdapter: chain });
  vi.spyOn(agent, 'peerId', 'get').mockReturnValue('event-log-query-test-peer');
  const internal = agent as unknown as {
    subscribedContextGraphs: Map<string, { subscribed: boolean; onChainId: string; onChainHash: string }>;
    onChainParticipantAgentsCache: Map<string, readonly string[]>;
  };
  internal.subscribedContextGraphs.set(GRAPH, { subscribed: true, onChainId: '7', onChainHash: NAME });
  try {
    await run({
      agent, readLog, chainRequest,
      query: (options) => agent.query('SELECT ?s WHERE { ?s ?p ?o } LIMIT 1', {
        contextGraphId: GRAPH, accessDenied: 'error', includeSharedMemory: false, ...options,
      }),
      keptRoster: () => internal.onChainParticipantAgentsCache.get('7'),
    });
  } finally {
    await agent.stop();
  }
}
const ofUser: AgentQueryOptions = { readersFromEventLog: true, callerAgentAddress: MEMBER };
const listed = (...participantAgents: string[]): ContextGraphLiveAuthority => ({ active: true, accessPolicy: 1, participantAgents });

describe('a query of the node\'s own user', () => {
  it.each([
    ['public', logged(), { active: true, accessPolicy: 0, participantAgents: [] }],
    ['private', logged({ accessPolicy: 1, participantAgents: [MEMBER] }), listed(MEMBER)],
  ] as const)('is answered on a %s graph without a chain request', async (_name, answer, onChain) => {
    await withAgent(answer, onChain as ContextGraphLiveAuthority, async ({ query, readLog, chainRequest }) => {
      await expect(query(ofUser)).resolves.toMatchObject({ bindings: [] });
      expect(readLog).toHaveBeenCalledWith(7n, { signal: expect.any(AbortSignal) });
      expect(chainRequest).not.toHaveBeenCalled();
    });
  });

  it('does not keep the older members for the readers that decide about other nodes', async () => {
    await withAgent(logged({ accessPolicy: 1, participantAgents: [MEMBER] }), listed(OUTSIDER), async ({ query, keptRoster }) => {
      await query(ofUser);
      expect(keptRoster()).toBeUndefined();
    });
  });

  it('asks the chain once before it refuses, and lets a member in who was just added', async () => {
    const before = logged({ accessPolicy: 1, participantAgents: [OUTSIDER] });
    await withAgent(before, listed(OUTSIDER), async ({ query, chainRequest }) => {
      await expect(query(ofUser)).rejects.toBeInstanceOf(QueryAccessDeniedError);
      expect(chainRequest).toHaveBeenCalledOnce();
    });
    await withAgent(before, listed(OUTSIDER, MEMBER), async ({ query, chainRequest }) => {
      await expect(query(ofUser)).resolves.toMatchObject({ bindings: [] });
      expect(chainRequest).toHaveBeenCalledOnce();
    });
  });

  it('is refused for a removed member once the log has no answer', async () => {
    await withAgent(undefined, listed(OUTSIDER), async ({ query, readLog, chainRequest }) => {
      await expect(query(ofUser)).rejects.toBeInstanceOf(QueryAccessDeniedError);
      expect(readLog).toHaveBeenCalledOnce();
      expect(chainRequest).toHaveBeenCalledOnce();
    });
  });

  it('is refused on a graph that was switched off', async () => {
    await withAgent(logged({ active: false }), { active: false, accessPolicy: 0, participantAgents: [] }, async ({ query, chainRequest }) => {
      await expect(query(ofUser)).rejects.toThrow();
      expect(chainRequest).toHaveBeenCalledOnce();
    });
  });
});

it('every other reader keeps asking as before', async () => {
  await withAgent(logged({ accessPolicy: 1, participantAgents: [MEMBER] }), listed(MEMBER), async ({ agent, query, readLog, chainRequest }) => {
    await query({ callerAgentAddress: MEMBER });
    await expect(agent.canReadContextGraph(GRAPH, { callerAgentAddress: MEMBER, authorityReadMode: 'finalized-index' })).resolves.toBe(true);
    await expect(agent.canReadContextGraph(GRAPH, { callerAgentAddress: MEMBER })).resolves.toBe(true);
    expect(chainRequest).toHaveBeenCalledTimes(3);
    expect(readLog).not.toHaveBeenCalled();
  });
});
