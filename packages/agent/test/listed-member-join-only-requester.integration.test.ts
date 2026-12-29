// SPDX-License-Identifier: Apache-2.0
/**
 * An agent of a node can leave a graph for the whole node as long as it is the only one of its agents that asks to join
 * it (#2862). Another one's request stays, whichever of the graph's two ids it is made with, and also when it is only
 * just being made. The same through the route: `unsubscribe-by-another-agent` of the CLI.
 */
import { describe, expect, it, vi } from 'vitest';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { DKGAgent } from '../src/index.js';
import { REQUESTER_JOIN_STATE_GRAPH, REQUESTER_JOIN_STATE_STATUS, requesterJoinStateSubject } from '../src/requester-join-state-record.js';
import { nextRequestOf } from './_helpers/graph-lock-watch.js';
import {
  encoded, messengerOf, queuedWrites, restartNode, savedRows, sharedChain, sleep, startAutomatic, startNode, stopNodesAfterEach,
  storeAsEarlierVersion, unconditionally,
} from './_helpers/listed-member-nodes.js';

vi.mock('../src/requester-join-locks.js', async (importOriginal) => (
  (await import('./_helpers/graph-lock-watch.js')).watchGraphLock(await importOriginal())));

stopNodesAfterEach();

const generation = (digit: number) => `0x${String(digit).repeat(64)}`;

/** A node with a second agent, and a new graph that it is subscribed to for each of `graph()`. */
async function twoAgents(chain = sharedChain(), saved?: ReturnType<typeof savedRows>) {
  const node = await startNode('Member', chain, saved);
  const { agent, address: own } = node;
  const { agentAddress: other } = await agent.registerAgent('second', { framework: 'test' });
  let graphs = 0;
  return {
    node, agent, own, other,
    graph: () => {
      const name = `0x${'5'.repeat(40)}/graph-${++graphs}`;
      agent.subscribeToContextGraph(name);
      const hash = agent.contextGraphWireId(name);
      return { name, hash, capitals: `0x${hash.slice(2).toUpperCase()}` };
    },
  };
}
/** From now on the store names the request with this generation first or last. Returns the requests of each answer. */
function requestNamed(agent: DKGAgent, requestGeneration: string, place: 'first' | 'last'): string[][] {
  const store = Reflect.get(agent, 'store') as TripleStore;
  const query = store.query.bind(store);
  const seen: string[][] = [];
  vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
    const found = await query(sparql, options);
    if (found.type !== 'bindings' || !sparql.includes(REQUESTER_JOIN_STATE_STATUS)) return found;
    const isIt = (row: Record<string, string>) => Number(row['generation']!.includes(requestGeneration));
    const bindings = found.bindings.toSorted((a, b) => (place === 'first' ? isIt(b) - isIt(a) : isIt(a) - isIt(b)));
    seen.push(bindings.map((row) => row['generation']!.replaceAll('"', '')));
    return { ...found, bindings };
  });
  return seen;
}
const isSubscribed = (agent: DKGAgent, graph: string) => agent.subscribedContextGraphs.get(graph)?.subscribed === true;

describe('an agent that leaves a graph as the only one that asks to join it', () => {
  type Request = readonly [by: 'own' | 'other', id: 'name' | 'hash' | 'capitals', status: 'pending' | 'approved' | 'rejected' | 'being made'];
  it('leaves it only when no other agent of the node asks', async () => {
    const { agent, own, other, graph } = await twoAgents();
    const cases: Array<[Request[], boolean]> = [
      [[['own', 'name', 'pending']], true],
      [[['own', 'name', 'approved']], true],
      [[['own', 'hash', 'pending']], true],
      [[['own', 'capitals', 'pending']], true],
      [[['own', 'name', 'being made']], true],
      [[['own', 'name', 'pending'], ['other', 'name', 'rejected']], true],
      [[], false],
      [[['own', 'name', 'rejected']], false],
      [[['other', 'name', 'pending']], false],
      [[['own', 'name', 'pending'], ['other', 'name', 'pending']], false],
      [[['own', 'name', 'pending'], ['other', 'name', 'approved']], false],
      [[['own', 'name', 'pending'], ['other', 'hash', 'pending']], false],
      [[['own', 'name', 'pending'], ['other', 'capitals', 'pending']], false],
      [[['own', 'name', 'pending'], ['other', 'name', 'being made']], false],
      [[['own', 'name', 'pending'], ['other', 'hash', 'being made']], false],
      [[['own', 'name', 'pending'], ['other', 'capitals', 'being made']], false],
    ];
    for (const [requests, leaves] of cases) {
      const ids = graph();
      const { name } = ids;
      for (const [digit, [by, id, status]] of requests.entries()) {
        const address = by === 'own' ? own : other;
        if (status === 'being made') {
          agent.userAsksForGraph(ids[id], address);
          continue;
        }
        await agent.setRequesterJoinRequestPending(ids[id], address, generation(digit + 1), 'curator');
        if (status !== 'pending') await agent.decideRequesterJoinRequest(ids[id], address, generation(digit + 1), status, 'curator');
      }
      const what = JSON.stringify(requests);
      // The hash alone doesn't tell who has asked by the name.
      expect(await agent.leaveAsOnlyJoinRequester(ids.hash, own), what).toBe(false);
      expect(isSubscribed(agent, name), what).toBe(true);
      expect(agent.knownGraphLeft(name), what).toBe(false);

      expect(await agent.leaveAsOnlyJoinRequester(name, own.toUpperCase().replace('0X', '0x')), what).toBe(leaves);
      expect(isSubscribed(agent, name), what).toBe(!leaves);
      expect(agent.knownGraphLeft(name), what).toBe(leaves);
    }
  }, 60_000);

  it('can keep the subscription, and changes nothing when the requests cannot be read', async () => {
    const { agent, own, graph } = await twoAgents();
    const { name } = graph();
    await agent.setRequesterJoinRequestPending(name, own, generation(1), 'curator');
    vi.spyOn(agent, 'readRequesterJoinRequestSummaries').mockRejectedValueOnce(new Error('store busy'));
    expect(await agent.leaveAsOnlyJoinRequester(name, own)).toBe(false);
    expect([isSubscribed(agent, name), agent.knownGraphLeft(name)]).toEqual([true, false]);

    expect(await agent.leaveAsOnlyJoinRequester(name, own, { keepSubscription: true })).toBe(true);
    expect([isSubscribed(agent, name), agent.knownGraphLeft(name)]).toEqual([true, true]);
  }, 60_000);

  it('takes no answer of the store that it cannot read for "nobody else asks"', async () => {
    const { agent, own, other, graph } = await twoAgents();
    const { name } = graph();
    await agent.setRequesterJoinRequestPending(name, other, generation(2), 'curator');
    agent.requesterJoinStateCache().clear();
    await agent.setRequesterJoinRequestPending(name, own, generation(1), 'curator');
    const store = Reflect.get(agent, 'store') as TripleStore;
    const query = store.query.bind(store);
    const unreadable = vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => (
      sparql.includes(REQUESTER_JOIN_STATE_STATUS) ? { type: 'boolean', value: true } : query(sparql, options)));
    const reason = 'the join requests of this node could not be read';
    expect(await agent.leaveAsOnlyJoinRequester(name, own)).toBe(false);
    await expect(agent.readRequesterJoinRequestState(name, other)).rejects.toThrow(reason);
    await expect(agent.decideRequesterJoinRequest(name, other, generation(2), 'approved', 'curator')).rejects.toThrow(reason);
    unreadable.mockRestore();
    expect([isSubscribed(agent, name), agent.knownGraphLeft(name)]).toEqual([true, false]);
    expect(await agent.decideRequesterJoinRequest(name, other, generation(2), 'approved', 'curator')).toMatchObject({ kind: 'approved' });
  }, 60_000);

  it.each([
    ['pending', 'rejected', 'first'], ['pending', 'rejected', 'last'], ['rejected', 'pending', 'first'], ['rejected', 'pending', 'last'],
  ] as const)('goes by the %s request of another agent beside a %s one of an earlier version, which the store names %s', async (status, before, place) => {
    const { agent, own, other, graph } = await twoAgents();
    const { name, hash, capitals } = graph();
    await agent.setRequesterJoinRequestPending(name, own, generation(1), 'curator');
    await agent.setRequesterJoinRequestPending(hash, other, generation(2), 'curator');
    if (status === 'rejected') await agent.decideRequesterJoinRequest(hash, other, generation(2), 'rejected', 'curator');
    await storeAsEarlierVersion(agent, capitals, other, before, generation(3));
    agent.requesterJoinStateCache().clear();
    const seen = requestNamed(agent, generation(3), place);

    expect(await agent.leaveAsOnlyJoinRequester(name, own)).toBe(status === 'rejected');
    const both = seen.find((rows) => rows.length === 2);
    expect(both, 'the reader had both').toEqual(place === 'first' ? [generation(3), generation(2)] : [generation(2), generation(3)]);
    expect(isSubscribed(agent, name)).toBe(status === 'pending');
    expect(agent.knownGraphLeft(name)).toBe(status === 'rejected');
    expect(await agent.readRequesterJoinRequestState(hash, other)).toMatchObject({ status, requestGeneration: generation(2) });
  }, 60_000);

  it.each(['first', 'last'] as const)('goes by a request of an earlier version when it cannot use the newer record, which the store names %s', async (place) => {
    const { agent, own, other, graph } = await twoAgents();
    const { name, hash, capitals } = graph();
    await agent.setRequesterJoinRequestPending(name, own, generation(1), 'curator');
    await agent.setRequesterJoinRequestPending(hash, other, generation(2), 'curator');
    const status = { graph: REQUESTER_JOIN_STATE_GRAPH, subject: requesterJoinStateSubject(hash, other), predicate: REQUESTER_JOIN_STATE_STATUS };
    const store = Reflect.get(agent, 'store') as TripleStore;
    await store.deleteByPattern(status);
    await store.insert([{ ...status, object: '"unknown to this version"' }]);
    await storeAsEarlierVersion(agent, capitals, other, 'pending', generation(3));
    agent.requesterJoinStateCache().clear();
    const seen = requestNamed(agent, generation(2), place);

    expect(await agent.leaveAsOnlyJoinRequester(name, own)).toBe(false);
    expect(seen).toContainEqual(place === 'first' ? [generation(2), generation(3)] : [generation(3), generation(2)]);
    expect(await agent.readRequesterJoinRequestState(hash, other)).toMatchObject({ status: 'pending', requestGeneration: generation(3) });
  }, 60_000);

  it.each([
    ['with capitals', false], ['with capitals', true], ['with some capitals', true],
  ])('sees a request that an earlier version stored by the hash %s (subscribed by it: %s)', async (_, subscribed) => {
    const { agent, own, other, graph } = await twoAgents();
    const { name, hash, capitals } = graph();
    const typed = _ === 'with capitals' ? capitals : `${capitals.slice(0, 34)}${hash.slice(34)}`;
    if (subscribed) agent.subscribeToContextGraph(typed);
    await agent.setRequesterJoinRequestPending(name, own, generation(1), 'curator');
    await storeAsEarlierVersion(agent, typed, other, 'pending', generation(2));
    expect(await agent.leaveAsOnlyJoinRequester(name, own)).toBe(false);
    expect(agent.knownGraphLeft(name)).not.toBe(true);

    // Its own is no reason against it.
    const alone = graph();
    if (subscribed) agent.subscribeToContextGraph(alone.capitals);
    await storeAsEarlierVersion(agent, alone.capitals, own, 'pending', generation(3));
    expect(await agent.leaveAsOnlyJoinRequester(alone.name, own)).toBe(true);
  }, 60_000);

  it.each([
    ['nobody else asks', false], ['another agent asks', false], ['another agent asks and leaves', true],
  ])('without a subscription, changes nothing about one that an earlier version repeated by the hash with some capitals (%s)', async (what, leaves) => {
    const { agent, own, other } = await twoAgents();
    const name = `0x${'5'.repeat(40)}/graph`;
    const hash = agent.contextGraphWireId(name);
    const typed = `0x${hash.slice(2, 34).toUpperCase()}${hash.slice(34)}`;
    await storeAsEarlierVersion(agent, typed, other, 'pending', generation(1), 'curator', 'manual-retry');
    // Nobody can tell by the name or the hash that it is there. With no record of what the user wants, and no subscription,
    // its approval doesn't count anyway, as in that version.
    if (what !== 'nobody else asks') await agent.setRequesterJoinRequestPending(name, own, generation(2), 'curator');
    if (leaves) expect(await agent.leaveAsOnlyJoinRequester(name, own)).toBe(true);
    expect(await agent.decideRequesterJoinRequest(typed, other, generation(1), 'approved', 'curator')).toMatchObject({ kind: 'withdrawn' });
  }, 60_000);

  it('leaves a request alone of an agent that the node could not load', async () => {
    const chain = sharedChain();
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const own = member.address;
    const { agentAddress: other } = await member.agent.registerAgent('second', { framework: 'test' });
    const name = `0x${'5'.repeat(40)}/graph`;
    const { agent } = member;
    // The other one asked, and the node has sent that again.
    await agent.setRequesterJoinRequestPending(name, other, generation(1), 'curator');
    expect(await startAutomatic(agent, name, other, generation(1), 'curator')).toMatchObject({ kind: 'started' });
    await agent.setRequesterJoinRequestPending(name, own, generation(2), 'curator');
    await agent.stop();

    const { wallet, dataDir } = member;
    member = await startNode('Member', chain, { wallet, dataDir, ...saved, beforeStart: (starting) => {
      const store = Reflect.get(starting, 'store') as TripleStore;
      const query = store.query.bind(store);
      vi.spyOn(store, 'query').mockImplementation(async (text, ...options) => {
        if (options[0]?.source === 'agent.agentKeyMigration') throw new Error('store is busy');
        return query(text, ...options);
      });
    } });
    expect(member.agent.listLocalAgents().map(({ agentAddress }) => agentAddress)).toEqual([own]);
    expect(await member.agent.leaveAsOnlyJoinRequester(name, own)).toBe(false);

    member = await restartNode(member, chain, saved);
    expect(await member.agent.decideRequesterJoinRequest(name, other, generation(1), 'approved', 'curator')).toMatchObject({ kind: 'approved' });
  }, 60_000);

  it.each(['cannot be put on record', 'does not go out', 'is refused'])('is the only one again once a request of another agent %s', async (outcome) => {
    const { agent, own, other, graph } = await twoAgents();
    const { name } = graph();
    await agent.setRequesterJoinRequestPending(name, own, generation(1), 'curator');
    const delegation = await agent.signJoinRequest(name, other);
    const send = vi.spyOn(messengerOf(agent), 'sendReliable');
    if (outcome === 'does not go out') send.mockRejectedValue(new Error('out of reach'));
    else send.mockResolvedValue({ delivered: true, response: encoded({ ok: false, error: 'unknown graph' }) });
    if (outcome === 'cannot be put on record') vi.spyOn(agent, 'setRequesterJoinRequestPending').mockRejectedValueOnce(new Error('store busy'));

    const asked = agent.forwardJoinRequest(name, delegation, 'second', 'curator').catch((error: Error) => error);
    expect(await agent.leaveAsOnlyJoinRequester(name, own), 'while it is being made').toBe(false);
    const answer = await asked;
    if (outcome === 'cannot be put on record') expect(answer).toMatchObject({ message: 'store busy' });
    else expect(answer).toMatchObject({ delivered: 0 });
    expect(await agent.leaveAsOnlyJoinRequester(name, own)).toBe(true);
  }, 60_000);

  it('does not count a request whose agent has no address in text', async () => {
    const { agent, own, other, graph } = await twoAgents();
    const { name } = graph();
    await agent.setRequesterJoinRequestPending(name, own, generation(1), 'curator');
    const delegation = { ...await agent.signJoinRequest(name, other), agentAddress: 1 as never };
    await expect(agent.forwardJoinRequest(name, delegation, 'second', 'curator')).rejects.toThrow(TypeError);
    expect(await agent.leaveAsOnlyJoinRequester(name, own)).toBe(true);
  }, 60_000);

  it.each(['name', 'hash'] as const)('has left before the node sends a request by itself for another agent, by the %s, that comes while it looks', async (id) => {
    const { agent, own, other, graph } = await twoAgents();
    const ids = graph();
    await agent.setRequesterJoinRequestPending(ids.name, own, generation(1), 'curator');
    const send = vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValue({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    const request = nextRequestOf(agent);
    const recorded = vi.spyOn(agent, 'setRequesterJoinRequestPending');
    const read = agent.readRequesterJoinRequestSummaries.bind(agent);
    const { promise: mayGoOn, resolve: goOn } = Promise.withResolvers<void>();
    const looks = vi.spyOn(agent, 'readRequesterJoinRequestSummaries');
    for (let ofBothIds = 0; ofBothIds < 2; ofBothIds++) {
      looks.mockImplementationOnce(async (...args) => {
        const found = await read(...args);
        await mayGoOn;
        return found;
      });
    }

    const left = agent.leaveAsOnlyJoinRequester(ids.name, own);
    await vi.waitFor(() => expect(looks).toHaveBeenCalledTimes(2));
    const sent = agent.forwardAutomaticJoinRequest(ids[id], other, 'curator', unconditionally);
    try {
      await request.isWaiting;
      expect(request.hasBegun(), 'nothing comes between the look and the leave').toBe(false);
      expect(recorded).not.toHaveBeenCalled();
    } finally {
      goOn();
    }
    expect(await left).toBe(true);
    expect(await sent).toEqual({ kind: 'sent' });
    expect(recorded).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  }, 60_000);

  it('does not keep a request of another agent waiting for the store, which has it as the later one', async () => {
    const chain = sharedChain();
    const saved = savedRows();
    const { node, agent, own, other, graph } = await twoAgents(chain, saved);
    const { name } = graph();
    await agent.setRequesterJoinRequestPending(name, own, generation(1), 'curator');
    const delegation = await agent.signJoinRequest(name, other);
    vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValue({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    await queuedWrites(agent);
    const { promise: storeWorks, resolve: goOn } = Promise.withResolvers<void>();
    const store = agent.storeGraphLeft.bind(agent);
    const storing = vi.spyOn(agent, 'storeGraphLeft').mockImplementationOnce(async (...args) => {
      await storeWorks;
      await store(...args);
    });
    const left = agent.leaveAsOnlyJoinRequester(name, own);
    try {
      await vi.waitFor(() => expect(storing).toHaveBeenCalledOnce());
      const asked = agent.forwardJoinRequest(name, delegation, 'second', 'curator');
      await vi.waitFor(async () => expect(await agent.readRequesterJoinRequestState(name, other)).toMatchObject({ status: 'pending' }));
      await sleep(0);
      goOn();
      expect(await asked).toMatchObject({ delivered: 1 });
    } finally {
      goOn();
    }
    expect(await left).toBe(true);
    expect(agent.knownGraphLeft(name), 'the other agent has asked since').toBe(false);
    expect(storing.mock.calls.map(([, isLeft]) => isLeft)).toEqual([true, false]);

    // Only the store tells after a restart, and the node still sends that request again.
    const { requestGeneration } = (await agent.readRequesterJoinRequestState(name, other))!;
    const { agent: restarted } = await restartNode(node, chain, saved);
    expect(restarted.knownGraphLeft(name)).toBeUndefined();
    expect(await startAutomatic(restarted, name, other, requestGeneration, 'curator')).toMatchObject({ kind: 'started' });
  }, 60_000);
});
