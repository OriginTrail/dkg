// SPDX-License-Identifier: Apache-2.0

import { CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE, contextGraphDataUri, contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DKGAgent } from '../src/index.js';
import {
  CURATOR, GRAPH, MEMBER, NETWORK, NEW_OWNER, OTHER_PEER, memberNode, scriptedChain, stopMemberNodes,
} from './_helpers/scripted-chain-member.js';

/**
 * A member of a private context graph checks, before and after every catalog
 * message with the approving curator's node, that this curator still owns the
 * graph, and that the node's own agent is still in the member list. Real agent,
 * access registry and chain reader; the chain is scripted.
 */

afterEach(stopMemberNodes);

/** The graph's own metadata names registration 7. */
const nameRegistration = (agent: DKGAgent) => agent.store.insert([{
  subject: contextGraphDataUri(GRAPH), predicate: CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE, object: '"7"', graph: contextGraphMetaGraphUri(GRAPH),
}]);

describe('the checks of a member around the catalog messages of a private graph that is not registered', () => {
  it('costs at most two chain requests per index pass, however many messages there are', async () => {
    const chain = scriptedChain();
    const { message } = await memberNode(chain);
    for (let second = 0; second < 60; second += 1) {
      chain.pass(1);
      expect(await message()).toBe(true);
    }
    // 60 messages with four lookups of the name each, over ten passes of the index.
    expect(chain.requests).toBeLessThanOrEqual(20);
  });

  it('goes by the registered owner and members from the first index pass that has seen them', async () => {
    const chain = scriptedChain();
    const { agent, message, nameHash } = await memberNode(chain);
    chain.pass(6);
    expect(await message()).toBe(true);

    const { resolveLocalAgentAddress } = agent.rfc64CatalogAccessAuthorityV1() as {
      resolveLocalAgentAddress(contextGraphId: string): Promise<string | null>;
    };
    chain.register(nameHash, CURATOR, [CURATOR]);
    // Until the next pass: the approved curator's node as before, and nobody else.
    for (let second = 0; second < 5; second += 1) {
      chain.pass(1);
      expect([await message(), await message(OTHER_PEER)]).toEqual([true, false]);
      expect(await resolveLocalAgentAddress(GRAPH)).toBe(MEMBER);
    }
    chain.pass(1);
    expect([await message(), await message(OTHER_PEER)]).toEqual([false, false]);
    expect(await resolveLocalAgentAddress(GRAPH)).toBeNull();
  });

  it('lets them through while the only registration belongs to neither the curator nor anybody the metadata names', async () => {
    const chain = scriptedChain();
    const { message, nameHash } = await memberNode(chain);
    chain.register(nameHash, NEW_OWNER);
    for (let second = 0; second < 12; second += 1) {
      chain.pass(1);
      expect([await message(), await message(OTHER_PEER)]).toEqual([true, false]);
    }
  });

  it('lets them through without a gap when the curator registers the graph', async () => {
    const chain = scriptedChain();
    const { agent, message, nameHash } = await memberNode(chain);
    chain.register(nameHash, CURATOR, [CURATOR, MEMBER]);
    for (let second = 0; second < 12; second += 1) {
      chain.pass(1);
      expect(await message()).toBe(true);
    }
    await expect(agent.readRfc64RegisteredAuthoritySnapshotV1(GRAPH, undefined, { freshness: 'bounded' }))
      .resolves.toMatchObject({ expectedOnChainId: 7n, snapshot: { owner: CURATOR } });
  });

  it.each([[6_000, 18], [30_000, 90]])('asks the chain again once an index with a tick of %i ms stands still for %i s', async (tickMs, limit) => {
    const chain = scriptedChain(tickMs);
    const { message, nameHash } = await memberNode(chain);
    chain.indexRuns = false;
    chain.register(nameHash, CURATOR, [CURATOR]);
    chain.pass(limit);
    expect(await message()).toBe(true);
    chain.pass(1);
    expect(await message()).toBe(false);
  });

  it('refuses them when neither the index nor the chain can answer', async () => {
    const chain = scriptedChain();
    const { message } = await memberNode(chain);
    expect(await message()).toBe(true);
    chain.indexRuns = false;
    chain.endpointFails = true;
    chain.pass(19);
    expect(await message()).toBe(false);
  });
});

it.each([
  { admitWhileOpen: true },
  { admitWhileOpen: true, freshness: 'bounded' as const },
  {},
])('asks the chain itself for a join decision and for every caller that did not choose otherwise (%j)', async (options) => {
  const chain = scriptedChain();
  const { agent, nameHash } = await memberNode(chain);
  chain.pass(1);
  await expect(agent.readRfc64CurrentCuratorAuthorityBindingV1(GRAPH, options))
    .resolves.toEqual({ agentAddress: CURATOR, authorityEra: '0' });
  chain.register(nameHash, NEW_OWNER);
  // It is not the curator's, so it counts only once the graph's own metadata names it.
  await expect(agent.readRfc64CurrentCuratorAuthorityBindingV1(GRAPH, options))
    .resolves.toEqual({ agentAddress: CURATOR, authorityEra: '0' });
  await nameRegistration(agent);
  // The index has not seen the registration yet.
  await expect(agent.readRfc64CurrentCuratorAuthorityBindingV1(GRAPH, options))
    .resolves.toEqual({ agentAddress: NEW_OWNER, authorityEra: '0' });
});

it('asks the chain itself for the own membership outside of the messages, and for a refresh of the policy', async () => {
  const chain = scriptedChain();
  const { agent, message, nameHash } = await memberNode(chain);
  chain.pass(1);
  expect(await agent.hasRfc64VerifiedPrivateMembershipV1(GRAPH)).toBe(true);
  expect(await agent.resolveRfc64VerifiedPrivateRosterV1(GRAPH)).toEqual([CURATOR, MEMBER]);
  chain.register(nameHash, CURATOR, [CURATOR]);
  // The index has not seen the registration yet, so only the messages still go by the old answer.
  expect(await message()).toBe(true);
  expect(await agent.hasRfc64VerifiedPrivateMembershipV1(GRAPH)).toBe(false);
  expect(await agent.resolveRfc64CatalogLocalAgentAddressV1(GRAPH)).toBeNull();
  expect(await agent.resolveRfc64VerifiedPrivateRosterV1(GRAPH)).toEqual([CURATOR]);

  const adopted = vi.fn((snapshot: unknown) => snapshot);
  vi.spyOn(agent as unknown as { rfc64PublicCatalogServiceV1: unknown }, 'rfc64PublicCatalogServiceV1', 'get').mockReturnValue({
    acceptedPolicySnapshot: () => null, acceptAuthoritativePolicySnapshot: adopted, deactivateReceiverContextGraph: () => undefined,
  });
  Reflect.set(agent.config, 'networkIdentity', { chainId: NETWORK });
  const roster = vi.spyOn(agent, 'resolveRfc64VerifiedPrivateRosterV1');
  await agent.reconcileRfc64CatalogAccessAuthorityV1(GRAPH);
  expect(roster.mock.calls).toEqual([[GRAPH]]);
  expect(adopted).toHaveBeenCalledWith(expect.objectContaining({
    roster: expect.objectContaining({ members: [{ agentAddress: CURATOR, roles: ['holder', 'provider'] }] }),
  }));
});
