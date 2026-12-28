import { describe, it, expect, vi } from 'vitest';
import { DKGAgent } from '../src/dkg-agent.js';
import { ContextGraphRegistrationInFlightError } from '../src/internal/registration-for-publish.js';
import { firstPublishGraph, tripleOf, type RegistrationEnd } from './_helpers/first-publish-graph.js';

/** Registering a graph takes some seconds. A publish into it that comes meanwhile has to wait, not to fail. */
describe('a publish that arrives while its graph is being registered', () => {
  let graphs = 0;

  async function graph(assets: readonly string[]) {
    const fixture = await firstPublishGraph(DKGAgent, `during-${++graphs}`, assets);
    const { node, id, owner } = fixture;
    const queued = async (name: string, options: Record<string, unknown> = {}) => {
      const request = await node.resolveFinalizedAssertionVmPublishIntent(id, name, { agentAddress: owner });
      return () => node.publishQueuedKnowledgeAssetVmPublish(request, { contextGraphId: id, quads: [tripleOf(name)], ...options });
    };
    const direct = (name: string) => () => node.publishFromFinalizedAssertion(id, name);
    /** What the daemon does for a queued job and for a direct publish: register on this one code, then publish once more. */
    const asTheDaemon = async (publish: () => Promise<unknown>) => {
      try {
        return await publish();
      } catch (error: any) {
        if (error.code !== 'CG_NOT_REGISTERED') throw error;
        await node.ensureRegisteredForPublish(id, { callerAgentAddress: owner });
        return await publish();
      }
    };
    return { ...fixture, queued, direct, asTheDaemon };
  }
  const outcomeOf = (work: Promise<unknown>) => work.then(() => 'done', (error: Error) => error.message);

  const starters = ['queued', 'direct', 'register route'] as const;
  const ends: RegistrationEnd[] = ['success', 'no funds', 'unknown'];
  it.each(starters.flatMap((starter) => ends.map((end) => [starter, end] as const)))(
    'started by: %s, end of the transaction: %s',
    async (starter, end) => {
      const g = await graph(['first', 'late-queued', 'late-direct']);
      const start = starter === 'register route'
        ? g.node.registerContextGraph(g.id, { callerAgentAddress: g.owner })
        : g.asTheDaemon(starter === 'queued' ? await g.queued('first') : g.direct('first'));
      const first = outcomeOf(start);
      await g.transactionIsOut();
      const late = [await g.queued('late-queued'), g.direct('late-direct')].map((publish) => outcomeOf(g.asTheDaemon(publish)));
      await g.met(2);
      g.next.later = end;
      g.end(end);

      const [started, ...answers] = await Promise.all([first, ...late]);
      if (end === 'success') {
        expect([started, ...answers]).toEqual(['done', 'done', 'done']);
        expect(g.registrations).toEqual(['success']);
        expect(g.published).toEqual(starter === 'register route' ? ['1', '1'] : ['1', '1', '1']);
        return;
      }
      expect(g.published).toEqual([]);
      if (end === 'no funds') {
        expect(answers).toEqual(answers.map(() => expect.stringContaining('insufficient funds')));
        // The two late publishes share the route's successor, too.
        expect(g.registrations).toHaveLength(starter === 'register route' ? 2 : 1);
      } else {
        expect(answers).toEqual(answers.map(() => expect.stringMatching(/Timed out|pending registration outcome/)));
        expect(g.registrations).toEqual(['unknown']);
      }
    },
  );

  it('waits as well when it already has the id, which the registration stores shortly before its end', async () => {
    const g = await graph(['late']);
    g.end('success');
    await g.node.registerContextGraph(g.id, { callerAgentAddress: g.owner });
    const encryption = vi.spyOn(g.node, '_resolveInlineEncryption');
    const late = await g.queued('late', { publishContextGraphId: '1' });
    g.node.contextGraphRegistrationsInFlight.add(g.id);
    const published = g.asTheDaemon(late);
    await vi.waitFor(() => expect(encryption.mock.settledResults[0]?.type).toBe('rejected'));
    g.node.contextGraphRegistrationsInFlight.delete(g.id);
    await published;
    expect(g.published).toEqual(['1']);
    expect(g.registrations).toHaveLength(1);
  });

  it('goes into the id of a graph that is registered already, once a second call to register it is over', async () => {
    const g = await graph(['late-queued', 'late-direct']);
    g.end('success');
    await g.node.registerContextGraph(g.id, { callerAgentAddress: g.owner });
    g.node.contextGraphRegistrationsInFlight.add(g.id);
    const late = [await g.queued('late-queued'), g.direct('late-direct')].map(g.asTheDaemon);
    await g.met(2);
    g.node.contextGraphRegistrationsInFlight.delete(g.id);
    await Promise.all(late);
    expect(g.published).toEqual(['1', '1']);
    expect(g.registrations).toHaveLength(1);
  });

  it('also waits when the registration begins after the publish has looked for the id', async () => {
    const g = await graph(['late']);
    const resolveEncryption = g.node._resolveInlineEncryption.bind(g.node);
    let route: Promise<unknown> | undefined;
    g.node._resolveInlineEncryption = async (...args: unknown[]) => {
      route ??= g.node.registerContextGraph(g.id, { callerAgentAddress: g.owner });
      if (g.registrations.length === 0) await g.transactionIsOut();
      return resolveEncryption(...args);
    };
    const late = g.asTheDaemon(g.direct('late'));
    await g.met(1);
    g.end('success');
    await Promise.all([late, route]);
    expect(g.published).toEqual(['1']);
    expect(g.registrations).toEqual(['success']);
  });

  it('waits as well when a call to register a registered graph begins after the lookup', async () => {
    const g = await graph(['queued', 'direct']);
    g.end('success');
    await g.node.registerContextGraph(g.id, { callerAgentAddress: g.owner });
    const resolveEncryption = g.node._resolveInlineEncryption.bind(g.node);
    for (const publish of [await g.queued('queued'), g.direct('direct')]) {
      g.node._resolveInlineEncryption = async (...args: unknown[]) => {
        g.node._resolveInlineEncryption = resolveEncryption;
        g.node.contextGraphRegistrationsInFlight.add(g.id);
        setTimeout(() => g.node.contextGraphRegistrationsInFlight.delete(g.id), 50);
        return resolveEncryption(...args);
      };
      await g.asTheDaemon(publish);
    }
    expect(g.published).toEqual(['1', '1']);
    expect(g.registrations).toHaveLength(1);
  });

  it('leaves other failures of these steps as they are', async () => {
    const g = await graph(['late']);
    const unreachable = new Error('connect ECONNREFUSED');
    g.node.getContextGraphOnChainId = vi.fn(async () => { throw unreachable; });
    await expect((await g.queued('late'))()).rejects.toBe(unreachable);
    await expect(g.direct('late')()).rejects.toBe(unreachable);
  });

  it('is not sent again when the same error comes from the publish itself', async () => {
    const g = await graph(['queued', 'direct']);
    g.end('success');
    await g.node.registerContextGraph(g.id, { callerAgentAddress: g.owner });
    const afterSending = vi.fn(async () => { throw new ContextGraphRegistrationInFlightError(g.id); });
    g.node.publisher.publish = afterSending;
    g.node.publisher.publishFromSharedMemory = afterSending;
    for (const publish of [await g.queued('queued'), g.direct('direct')]) {
      await expect(g.asTheDaemon(publish)).rejects.toBeInstanceOf(ContextGraphRegistrationInFlightError);
    }
    expect(afterSending).toHaveBeenCalledTimes(2);
  });

  it('starts over when the registration it met has ended before the refusal is looked at', async () => {
    const g = await graph([]);
    g.end('success');
    const lookUp = g.node.getContextGraphOnChainId.bind(g.node);
    g.node.getContextGraphOnChainId = vi.fn(lookUp)
      .mockRejectedValueOnce(new ContextGraphRegistrationInFlightError(g.id));
    await g.node.ensureRegisteredForPublish(g.id, { callerAgentAddress: g.owner });
    expect(g.registrations).toEqual(['success']);
  });
});
