import { describe, it, expect, vi } from 'vitest';
import { ethers } from 'ethers';
import { DKGAgent } from '../src/dkg-agent.js';
import { firstPublishGraph, tripleOf } from './_helpers/first-publish-graph.js';

const STRANGER = `0x${'33'.repeat(20)}`;
let graphs = 0;

/** A graph whose name has a number on chain for each entry of `registrations`; this node holds none of them. */
async function graph(registrations: ReadonlyArray<{ by?: string; retired?: boolean; accessPolicy?: 0 | 1 }>) {
  const fixture = await firstPublishGraph(DKGAgent, `several-${++graphs}`, ['queued', 'direct']);
  const { node, id, owner } = fixture;
  fixture.end('success');
  const { chain } = node;
  for (const { by = owner, retired = false, accessPolicy = 0 } of registrations) {
    Object.assign(chain, { signerAddress: by });
    const { contextGraphId } = await chain.createOnChainContextGraph({
      accessPolicy, publishPolicy: 1, nameHash: ethers.id(id), participantAgents: [],
    });
    if (retired) chain.contextGraphs.get(contextGraphId).active = false;
  }
  Object.assign(chain, { signerAddress: owner });
  fixture.registrations.length = 0;
  const request = await node.resolveFinalizedAssertionVmPublishIntent(id, 'queued', { agentAddress: owner });
  const lanes = {
    queued: (options: Record<string, unknown> = {}) => node.publishQueuedKnowledgeAssetVmPublish(
      request, { contextGraphId: id, quads: [tripleOf('queued')], ...options },
    ),
    direct: () => node.publishFromFinalizedAssertion(id, 'direct'),
  };
  /** What the daemon does in both lanes: register on this one code, then publish once more. */
  const asTheDaemon = async (publish: () => Promise<unknown>) => {
    try {
      return await publish();
    } catch (error: any) {
      if (error.code !== 'CG_NOT_REGISTERED') throw error;
      await node.ensureRegisteredForPublish(id, { callerAgentAddress: owner });
      return await publish();
    }
  };
  return { ...fixture, lanes, asTheDaemon };
}

/** The chain accepts a name again after its registration, so one name can have several numbers. */
describe.each(['queued', 'direct'] as const)('a %s publish into a graph whose name has several numbers on chain', (lane) => {
  it('goes into the one that is not retired, and registers nothing', async () => {
    const g = await graph([{ retired: true }, {}]);
    await g.asTheDaemon(() => g.lanes[lane]());
    expect(g.published).toEqual(['2']);
    expect(g.registrations).toEqual([]);
    await expect(g.node.getContextGraphOnChainId(g.id)).resolves.toBe('2');
  });

  it.each([
    ['two are in use', [{}, {}], /more than one number on chain \(1, 2\), and the node does not choose one for you\. Create the graph under another id\./],
    ['the one in use is somebody else\'s', [{ retired: true }, { by: STRANGER }], /registered by 0x3{40}/],
    ['the one in use has the other access policy', [{ retired: true }, { accessPolicy: 1 as const }], /is private, the graph on this node is public/],
  ])('is refused with the reason when %s', async (_case, registrations, reason) => {
    const g = await graph(registrations);
    await expect(g.asTheDaemon(() => g.lanes[lane]())).rejects.toMatchObject({
      code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(reason),
    });
    expect(g.published).toEqual([]);
    expect(g.registrations).toEqual([]);
  });

  it('registers the graph once when all of them are retired', async () => {
    const g = await graph([{ retired: true }, { retired: true }]);
    await g.asTheDaemon(() => g.lanes[lane]());
    expect(g.published).toEqual(['3']);
    expect(g.registrations).toEqual(['success']);
  });
});

describe('a private graph whose name has several numbers on chain', () => {
  const MEMBERS = [`0x${'44'.repeat(20)}`, `0x${'55'.repeat(20)}`];

  /** The daemon's step between the two tries of a publish. */
  async function register(retired: readonly boolean[]) {
    const fixture = await firstPublishGraph(DKGAgent, `private-${++graphs}`, [], { accessPolicy: 1, allowedAgents: MEMBERS });
    const { node, id, owner } = fixture;
    const participantAgents: string[] = await node.getContextGraphParticipantAgentAddresses(id);
    expect(participantAgents.map((agent) => agent.toLowerCase())).toEqual(expect.arrayContaining(MEMBERS));
    fixture.end('success');
    for (const isRetired of retired) {
      const { contextGraphId } = await node.chain.createOnChainContextGraph({
        accessPolicy: 1, publishPolicy: 1, nameHash: ethers.id(id), participantAgents,
      });
      if (isRetired) node.chain.contextGraphs.get(contextGraphId).active = false;
    }
    const sent = vi.spyOn(node.chain, 'createOnChainContextGraph');
    await node.ensureRegisteredForPublish(id, { callerAgentAddress: owner });
    return { sent, participantAgents, number: await node.getContextGraphOnChainId(id) };
  }

  it('is registered once more as private with the same members when all of them are retired', async () => {
    const { sent, participantAgents, number } = await register([true, true]);
    expect(sent).toHaveBeenCalledTimes(1);
    const [request] = sent.mock.calls[0] as [{ accessPolicy: number; participantAgents: string[] }];
    expect(request.accessPolicy).toBe(1);
    expect([...request.participantAgents].sort()).toEqual([...participantAgents].sort());
    expect(number).toBe('3');
  });

  it('takes over the one that is not retired, and registers nothing', async () => {
    const { sent, number } = await register([true, false]);
    expect(sent).not.toHaveBeenCalled();
    expect(number).toBe('2');
  });
});

it('names the numbers when this node has the graph as registered without a number', async () => {
  const g = await graph([{ retired: true }, {}]);
  vi.spyOn(g.node, 'readLocalContextGraphRegistrationStatus').mockResolvedValue('registered');
  for (const lane of ['queued', 'direct'] as const) {
    const refused = await g.asTheDaemon(() => g.lanes[lane]()).catch((error: unknown) => error) as Error;
    expect(refused).toMatchObject({
      code: 'CONTEXT_GRAPH_NAME_TAKEN',
      message: expect.stringMatching(/has it as registered but holds no number for it, and its name has more than one number on chain \(1, 2\)/),
    });
    // Clients read this phrase as success.
    expect(refused.message).not.toMatch(/already registered/i);
  }
  expect(g.published).toEqual([]);
  expect(g.registrations).toEqual([]);
});

it('sends nothing when the chain does not give every registration of the name', async () => {
  const g = await graph([{ retired: true }, {}]);
  const incomplete = new Error('the registry has 2 Context Graphs, but the creation events of only 1 came back');
  vi.spyOn(g.node.chain, 'resolveContextGraphIdsByNameHashes').mockRejectedValue(incomplete);
  await expect(g.asTheDaemon(g.lanes.direct)).rejects.toMatchObject({
    code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', message: expect.stringMatching(/nothing was sent.*Try again.*only 1 came back/),
  });
  await expect(g.node.registerContextGraph(g.id, { callerAgentAddress: g.owner })).rejects.toMatchObject({
    code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE',
  });
  expect(g.published).toEqual([]);
  expect(g.registrations).toEqual([]);
});

it('a queued publish does not trust the number it was queued with when the name has several on chain', async () => {
  const g = await graph([{ retired: true }, {}, { by: STRANGER, retired: true }]);
  await g.asTheDaemon(() => g.lanes.queued({ publishContextGraphId: '3' }));
  expect(g.published).toEqual(['2']);
  expect(g.registrations).toEqual([]);
});

it.each(['queued', 'direct'] as const)('a %s publish says what to do to a caller that does not register', async (lane) => {
  const g = await graph([{ retired: true }, {}]);
  await expect(g.lanes[lane]()).rejects.toMatchObject({
    code: 'CG_NOT_REGISTERED', message: expect.stringMatching(/more than one number there\. Register it on this node first/),
  });
});

it('leaves out the numbers of a name that has very many', async () => {
  const g = await graph(Array.from({ length: 9 }, () => ({})));
  await expect(g.asTheDaemon(g.lanes.direct)).rejects.toThrow(/more than one number on chain \(1, 2, 3 and 6 more\)/);
});
