// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import type { DKGAgent } from '../src/dkg-agent.js';
import { QueryMethods } from '../src/dkg-agent-query.js';
import { observeCallerReadAccess } from '../src/context-graph-read-observation.js';

const caller = '0x' + '22'.repeat(20);
const id = 'read-observation';

it('bypasses a bounded private roster without changing the default for ordinary reads', async () => {
  const registered = vi.fn(async (_id: string, opts: { freshness: string }) => ({
    kind: 'private', onChainId: 22n, participantAgents: opts.freshness === 'bounded' ? [caller] : [],
  }));
  const agent = {
    config: {}, subscribedContextGraphs: new Map(),
    resolveRegisteredContextGraphAuthority: registered,
    resolveContextGraphReadAuthority: QueryMethods.prototype.resolveContextGraphReadAuthority,
    isAgentAddressAllowed: QueryMethods.prototype.isAgentAddressAllowed,
    getContextGraphAllowedPeers: async () => null,
    keepsContextGraphLocally: () => true,
  } as unknown as DKGAgent;
  expect(await agent.resolveContextGraphReadAuthority(id, { callerAgentAddress: caller }))
    .toMatchObject({ outcome: 'allowed' });
  const signal = new AbortController().signal;
  expect(await observeCallerReadAccess(agent, id, caller, signal)).toEqual({ outcome: 'refused' });
  expect(registered.mock.calls.map(([, opts]) => opts.freshness)).toEqual(['bounded', 'live']);
});

it.each(['missing', 'different', 'stalled'])('attributes %s legacy policy evidence to local state', async mode => {
  const controller = new AbortController();
  const agent = {
    resolveContextGraphReadAuthority: async () => ({
      outcome: 'allowed', source: 'legacy-local', grantScope: 'caller', reason: 'local-agent-allowlist',
    }),
    getExplicitAccessPolicy: async () => {
      if (mode === 'stalled') {
        controller.abort();
        return new Promise(() => {});
      }
      return mode === 'missing' ? null : 'public';
    },
  } as unknown as DKGAgent;
  expect(await observeCallerReadAccess(agent, id, caller, controller.signal)).toMatchObject({
    outcome: 'unavailable', source: 'legacy-local', reason: 'local-access-policy-unavailable', dependency: 'local-state',
  });
});
