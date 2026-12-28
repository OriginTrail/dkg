// SPDX-License-Identifier: Apache-2.0
/**
 * What a registration writes about the owner of a graph, and when. The graphs a
 * node creates at start and the ones it follows can have no curator here. The
 * registration makes the caller their curator, but only when it goes ahead.
 */
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { contextGraphDataUri, contextGraphMetaUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import { OxigraphStore, StoreSchedulerBusyError, type TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { hasAuthoritativePrivateMetaDefinition } from '../src/context-graph-private-meta-proof.js';
import { DKGAgent } from '../src/index.js';

const STRANGER = '0x2222222222222222222222222222222222222222';
const MEMBER = '0x3333333333333333333333333333333333333333';
const KINDS = [['public', 0], ['private', 1]] as const;

let created = 0;

async function node(chain: MockChainAdapter, store: TripleStore = new OxigraphStore()): Promise<any> {
  created += 1;
  const agent = await DKGAgent.create({ name: `refused-${created}`, chainAdapter: chain, store }) as any;
  agent.node = { peerId: '12D3KooWRefusedRegistration', libp2p: { getPeers: () => [] } };
  agent.gossip = {
    subscribe: vi.fn(), unsubscribe: vi.fn(), onMessage: vi.fn(), offMessage: vi.fn(), publish: vi.fn(async () => undefined),
  };
  return agent;
}

/** A node with a graph as it creates one at start: without a creator and a curator. */
async function nodeWithOwnerlessGraph(id: string, accessPolicy: 0 | 1 = 0, chain = new MockChainAdapter()) {
  const agent = await node(chain);
  await agent.ensureContextGraphLocal({ id, name: id, curated: accessPolicy === 1 });
  return { agent, chain, owner: chain.signerAddress, sent: vi.spyOn(chain, 'createOnChainContextGraph') };
}

async function registerAs(chain: MockChainAdapter, signer: string, id: string, accessPolicy: 0 | 1 = 0, participantAgents: string[] = []) {
  const own = chain.signerAddress;
  Object.assign(chain, { signerAddress: signer });
  try {
    return (await chain.createOnChainContextGraph({
      accessPolicy, publishPolicy: 1 - accessPolicy, nameHash: ethers.id(id), participantAgents,
    })).contextGraphId.toString();
  } finally {
    Object.assign(chain, { signerAddress: own });
  }
}

/** Everything this node stores about the graph itself. */
async function rows(agent: any, id: string): Promise<string[]> {
  const result = await agent.store.query(`SELECT ?g ?p ?o WHERE { GRAPH ?g { <${contextGraphDataUri(id)}> ?p ?o } }`);
  return result.bindings.map(({ g, p, o }: Record<string, string>) => `${g} ${p} ${o}`).sort();
}

const curatorOf = (agent: any, id: string): Promise<string | null> => agent.getContextGraphCurator(id);
const creatorOf = (agent: any, id: string): Promise<string | null> => agent.getContextGraphCreator(id);
const statusOf = (agent: any, id: string): Promise<string | null> => agent.readLocalContextGraphRegistrationStatus(id);
const did = (agent: string) => `did:dkg:agent:${agent}`;

describe('a registration of a graph without a curator here', () => {
  it.each(KINDS)('leaves the graph as it was when somebody else has the name (%s)', async (kind, accessPolicy) => {
    const id = `taken-${kind}`;
    const { agent, chain, owner, sent } = await nodeWithOwnerlessGraph(id, accessPolicy);
    await registerAs(chain, STRANGER, id, accessPolicy);
    sent.mockClear();
    const before = await rows(agent, id);

    await expect(agent.registerContextGraph(id, { callerAgentAddress: owner }))
      .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN' });

    expect(sent).not.toHaveBeenCalled();
    expect(await rows(agent, id)).toEqual(before);
    expect(await curatorOf(agent, id)).toBeNull();
    expect(await creatorOf(agent, id)).toBeNull();
  });

  it('leaves the graph as it was when the chain gives no answer, and registers it on the next try', async () => {
    const id = 'no-answer';
    const { agent, chain, owner, sent } = await nodeWithOwnerlessGraph(id);
    vi.spyOn(chain, 'resolveContextGraphIdsByNameHashes').mockRejectedValueOnce(new Error('no answer'));
    const before = await rows(agent, id);

    await expect(agent.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toThrow('no answer');
    expect(await rows(agent, id)).toEqual(before);

    await agent.registerContextGraph(id, { callerAgentAddress: owner });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(await curatorOf(agent, id)).toBe(did(owner));
  });

  it.each(KINDS)('has the owner stored and flushed before the transaction is sent (%s)', async (kind, accessPolicy) => {
    const id = `free-${kind}`;
    const { agent, chain, owner, sent } = await nodeWithOwnerlessGraph(id, accessPolicy);
    const steps: string[] = [];
    const flush = agent.store.flush.bind(agent.store);
    agent.store.flush = async () => { steps.push(`flush ${await curatorOf(agent, id)} ${await statusOf(agent, id)}`); await flush(); };
    const send = MockChainAdapter.prototype.createOnChainContextGraph.bind(chain);
    sent.mockImplementation(async (params) => { steps.push('send'); return send(params); });

    await agent.registerContextGraph(id, { callerAgentAddress: owner });

    expect(steps.slice(0, 2)).toEqual([`flush ${did(owner)} pending`, 'send']);
    expect(await creatorOf(agent, id)).toBe(did(agent.peerId));
    expect(await statusOf(agent, id)).toBe('registered');
    // The creator is where the rest of the definition is, and only a public graph says so in its own metadata.
    const stored = await rows(agent, id);
    const home = accessPolicy === 1 ? contextGraphMetaUri(id) : contextGraphDataUri('ontology');
    expect(stored.filter((row) => row.includes(` ${DKG_ONTOLOGY.DKG_CREATOR} `))).toEqual([`${home} ${DKG_ONTOLOGY.DKG_CREATOR} ${did(agent.peerId)}`]);
    expect(stored.includes(`${contextGraphMetaUri(id)} ${DKG_ONTOLOGY.DKG_ACCESS_POLICY} "public"`)).toBe(accessPolicy === 0);
  });

  // Without a policy of its own, a graph is private here only as long as somebody is on its list.
  describe.each([
    ['without a curator', false],
    ['with a curator', true],
  ])('that only its list makes private, %s', (_kind, hasCurator) => {
    async function nodeWithListedGraph(id: string, predicate: string, listed: string) {
      const scenario = await nodeWithOwnerlessGraph(id);
      const { agent, owner } = scenario;
      const row = { subject: contextGraphDataUri(id), graph: contextGraphMetaUri(id) };
      await agent.store.deleteByPattern({ subject: row.subject, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY });
      await agent.store.insert([
        { ...row, predicate, object: `"${listed}"` },
        ...(hasCurator ? [
          { ...row, predicate: DKG_ONTOLOGY.DKG_CREATOR, object: did(agent.peerId) },
          { ...row, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: did(owner) },
        ] : []),
      ]);
      agent.contextGraphMetaProjection.markDirty(id);
      expect(await agent.getExplicitAccessPolicy(id)).toBeNull();
      expect(await agent.isPrivateContextGraph(id)).toBe(true);
      return scenario;
    }

    it('is registered as private and stays private when the only listed agent is removed', async () => {
      const id = `listed-agent-${hasCurator}`;
      const { agent, owner, sent } = await nodeWithListedGraph(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, MEMBER);

      await agent.registerContextGraph(id, { callerAgentAddress: owner });
      expect(sent.mock.calls[0]![0]).toMatchObject({ accessPolicy: 1, participantAgents: [MEMBER] });

      await agent.removeAgentFromContextGraph(id, MEMBER, owner);
      expect((await agent.getCgMeta(id)).allowedAgents).toEqual([]);
      expect(await agent.isPrivateContextGraph(id)).toBe(true);
    });

    it.each([
      ['agents', DKG_ONTOLOGY.DKG_ALLOWED_AGENT, MEMBER],
      ['peers', DKG_ONTOLOGY.DKG_ALLOWED_PEER, '12D3KooWListedPeer'],
      ['participants', DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT, MEMBER],
    ])('has metadata that a member accepts (list of %s)', async (list, predicate, listed) => {
      const id = `listed-${list}-${hasCurator}`;
      const { agent, owner, sent } = await nodeWithListedGraph(id, predicate, listed);
      const metadata = async () => (await agent.store.query(
        `SELECT ?p ?o WHERE { GRAPH <${contextGraphMetaUri(id)}> { <${contextGraphDataUri(id)}> ?p ?o } }`,
      )).bindings.map(({ p, o }: Record<string, string>) => ({
        subject: contextGraphDataUri(id), predicate: p, object: o, graph: contextGraphMetaUri(id),
      }));
      expect(hasAuthoritativePrivateMetaDefinition(id, await metadata())).toBe(false);

      await agent.registerContextGraph(id, { callerAgentAddress: owner });
      expect(sent.mock.calls[0]![0]).toMatchObject({ accessPolicy: 1 });
      expect(hasAuthoritativePrivateMetaDefinition(id, await metadata())).toBe(true);
    });

    /** Another access policy for the graph arrives while its name is looked up. */
    function policyDuringLookup(agent: any, chain: MockChainAdapter, id: string, policy: string, graph: string) {
      vi.spyOn(chain, 'resolveContextGraphIdsByNameHashes').mockImplementationOnce(async (names) => {
        await agent.store.insert([{
          subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: `"${policy}"`, graph,
        }]);
        agent.contextGraphMetaProjection.markDirty(id);
        return new Map(names.map((name) => [name, null]));
      });
    }

    it.each(['public', 'private'])('says that it is private in its own metadata when the catalogue says %s meanwhile', async (policy) => {
      const id = `catalogue-${policy}-${hasCurator}`;
      const { agent, chain, owner, sent } = await nodeWithListedGraph(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, MEMBER);
      policyDuringLookup(agent, chain, id, policy, contextGraphDataUri('ontology'));

      await agent.registerContextGraph(id, { callerAgentAddress: owner });
      expect(sent.mock.calls[0]![0]).toMatchObject({ accessPolicy: 1 });
      expect((await agent.getOwnCgMetaFacts(id)).accessPolicy).toBe('private');
      expect(await agent.isPrivateContextGraph(id)).toBe(true);
    });

    it('sends nothing when its own metadata says public meanwhile', async () => {
      const id = `own-public-${hasCurator}`;
      const { agent, chain, owner, sent } = await nodeWithListedGraph(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, MEMBER);
      policyDuringLookup(agent, chain, id, 'public', contextGraphMetaUri(id));
      const before = await rows(agent, id);

      await expect(agent.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toThrow('is public according to its own metadata');
      expect(sent).not.toHaveBeenCalled();
      expect(await rows(agent, id)).toEqual([...before, `${contextGraphMetaUri(id)} ${DKG_ONTOLOGY.DKG_ACCESS_POLICY} "public"`].sort());
    });

    it('leaves the graph as it was when somebody else has the name', async () => {
      const id = `listed-taken-${hasCurator}`;
      const { agent, chain, owner } = await nodeWithListedGraph(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, MEMBER);
      await registerAs(chain, STRANGER, id, 1, [MEMBER]);
      const before = await rows(agent, id);

      await expect(agent.registerContextGraph(id, { callerAgentAddress: owner }))
        .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN' });
      expect(await rows(agent, id)).toEqual(before);
    });
  });

  it('gets its curator with the earlier registration of the same owner', async () => {
    const id = 'own-earlier';
    const { agent, chain, owner, sent } = await nodeWithOwnerlessGraph(id);
    const onChainId = await registerAs(chain, owner, id);
    sent.mockClear();

    await expect(agent.registerContextGraph(id, { callerAgentAddress: owner })).resolves.toEqual({ onChainId, alreadyOnChain: true });
    expect(sent).not.toHaveBeenCalled();
    expect(await curatorOf(agent, id)).toBe(did(owner));
  });

  it('gets its curator with the number that the node holds already', async () => {
    const id = 'own-held';
    const { agent, chain, owner, sent } = await nodeWithOwnerlessGraph(id);
    const onChainId = await registerAs(chain, owner, id);
    sent.mockClear();
    expect(agent.bindOnChainContextGraphIdFromNameHash(ethers.id(id), onChainId)).toBeTruthy();

    await expect(agent.registerContextGraph(id, { callerAgentAddress: owner })).resolves.toMatchObject({ onChainId, alreadyOnChain: true });
    expect(sent).not.toHaveBeenCalled();
    expect(await curatorOf(agent, id)).toBe(did(owner));
    expect(await statusOf(agent, id)).toBe('registered');
  });

  it('still says that it is already registered, and changes nothing', async () => {
    const id = 'registered';
    const { agent, owner } = await nodeWithOwnerlessGraph(id);
    await agent.store.deleteByPattern({ subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS });
    await agent.store.insert([{
      subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: '"registered"', graph: contextGraphMetaUri(id),
    }]);
    agent.contextGraphMetaProjection.markDirty(id);
    const before = await rows(agent, id);

    await expect(agent.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toThrow('is already registered on-chain');
    expect(await rows(agent, id)).toEqual(before);
  });

  it('keeps a curator that was synced while the name was looked up, and sends nothing', async () => {
    const id = 'synced-meanwhile';
    const { agent, chain, owner, sent } = await nodeWithOwnerlessGraph(id);
    vi.spyOn(chain, 'resolveContextGraphIdsByNameHashes').mockImplementationOnce(async (names) => {
      await agent.store.insert([{
        subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_CURATOR, object: did(STRANGER), graph: contextGraphMetaUri(id),
      }]);
      agent.contextGraphMetaProjection.markDirty(id);
      return new Map(names.map((name) => [name, null]));
    });

    await expect(agent.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toThrow(`got the curator ${did(STRANGER)}`);
    expect(sent).not.toHaveBeenCalled();
    expect(await curatorOf(agent, id)).toBe(did(STRANGER));
    expect(await statusOf(agent, id)).toBe('unregistered');
  });
});

describe('a registration of a graph without a curator here that is cut off', () => {
  const isOwnerWrite = (quads: readonly { predicate: string }[]) => quads.some(({ predicate }) => predicate === DKG_ONTOLOGY.DKG_CURATOR);

  it('waits out a busy store for the owner, and sends one transaction', async () => {
    const id = 'busy-owner';
    const { agent, owner, sent } = await nodeWithOwnerlessGraph(id);
    const insert = agent.store.insert.bind(agent.store);
    let refusals = 0;
    agent.store.insert = async (quads: any, options: any) => {
      if (isOwnerWrite(quads) && (refusals += 1) === 1) {
        throw new StoreSchedulerBusyError('queue_full', 'normal', 'insert');
      }
      return insert(quads, options);
    };

    await agent.registerContextGraph(id, { callerAgentAddress: owner });
    expect(refusals).toBe(2);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(await curatorOf(agent, id)).toBe(did(owner));
  });

  // The next node starts on the store that the one that was cut off left behind.
  it.each(['the owner', 'the pending status'])('sends nothing before %s is stored, and the restarted node registers once', async (failing) => {
    const id = `cut-off-${failing.replaceAll(' ', '-')}`;
    const { agent, chain, owner, sent } = await nodeWithOwnerlessGraph(id);
    const insert = agent.store.insert.bind(agent.store);
    const update = agent.store.update.bind(agent.store);
    agent.store.insert = async (quads: any, options: any) => {
      if (failing === 'the owner' && isOwnerWrite(quads)) throw new Error('cut off');
      return insert(quads, options);
    };
    agent.store.update = async (sparql: string, options: any) => {
      if (failing === 'the pending status' && sparql.includes('"pending"')) throw new Error('cut off');
      return update(sparql, options);
    };
    await expect(agent.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toThrow('cut off');
    expect(sent).not.toHaveBeenCalled();
    Object.assign(agent.store, { insert, update });

    const restarted = await node(chain, agent.store);
    expect(await statusOf(restarted, id)).toBe('unregistered');
    expect(await curatorOf(restarted, id)).toBe(failing === 'the owner' ? null : did(owner));
    await restarted.registerContextGraph(id, { callerAgentAddress: owner });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(await curatorOf(restarted, id)).toBe(did(owner));
  });

  it('knows its owner after the transaction, and only that one can finish it', async () => {
    const id = 'cut-off-after-sending';
    const { agent, chain, owner, sent } = await nodeWithOwnerlessGraph(id);
    const send = MockChainAdapter.prototype.createOnChainContextGraph.bind(chain);
    sent.mockImplementation(async (params) => { await send(params); throw new Error('cut off'); });
    await expect(agent.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toThrow('cut off');

    const restarted = await node(chain, agent.store);
    expect(await statusOf(restarted, id)).toBe('pending');
    expect(await curatorOf(restarted, id)).toBe(did(owner));
    await expect(restarted.registerContextGraph(id, { callerAgentAddress: MEMBER })).rejects.toThrow('Only the context graph curator');
    await expect(restarted.registerContextGraph(id, { callerAgentAddress: owner })).resolves.toMatchObject({ onChainId: '1' });
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it.each([['its own', true], ['somebody else\'s', false]])('gets a curator from a pending registration only when it is %s', async (_whose, own) => {
    const id = `pending-${own}`;
    const { agent, chain, owner, sent } = await nodeWithOwnerlessGraph(id);
    await registerAs(chain, own ? owner : STRANGER, id);
    sent.mockClear();
    await agent.store.deleteByPattern({ subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS });
    await agent.store.insert([{
      subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: '"pending"', graph: contextGraphMetaUri(id),
    }]);
    agent.contextGraphMetaProjection.markDirty(id);

    const attempt = agent.registerContextGraph(id, { callerAgentAddress: owner });
    if (own) await expect(attempt).resolves.toMatchObject({ onChainId: '1' });
    else await expect(attempt).rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN' });
    expect(sent).not.toHaveBeenCalled();
    expect(await curatorOf(agent, id)).toBe(own ? did(owner) : null);
  });
});

describe('who can register a graph without an address as its curator', () => {
  it.each([
    ['a peer as its curator', DKG_ONTOLOGY.DKG_CURATOR, /has a peer-scoped curator/],
    ['another node as its creator', DKG_ONTOLOGY.DKG_CREATOR, /has no address-scoped curator and was created by/],
  ])('refuses a graph with %s', async (_kind, predicate, message) => {
    const id = 'foreign-peer';
    const { agent, owner, sent } = await nodeWithOwnerlessGraph(id);
    await agent.store.insert([{ subject: contextGraphDataUri(id), predicate, object: did('12D3KooWAnotherPeer'), graph: contextGraphMetaUri(id) }]);
    agent.contextGraphMetaProjection.markDirty(id);
    const before = await rows(agent, id);

    await expect(agent.registerContextGraph(id, { callerAgentAddress: owner })).rejects.toThrow(message);
    expect(await rows(agent, id)).toEqual(before);
    expect(sent).not.toHaveBeenCalled();
  });

  it('refuses a caller without an address, and replaces its own peer ID as curator', async () => {
    const id = 'own-peer';
    const { agent, owner, sent } = await nodeWithOwnerlessGraph(id);
    await agent.store.insert([{ subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_CURATOR, object: did(agent.peerId), graph: contextGraphMetaUri(id) }]);
    agent.contextGraphMetaProjection.markDirty(id);

    await expect(agent.registerContextGraph(id, { callerAgentAddress: 'nobody' })).rejects.toThrow('without an address-scoped curator');
    expect(sent).not.toHaveBeenCalled();
    await agent.registerContextGraph(id, { callerAgentAddress: owner });
    expect((await agent.getCgMeta(id)).curators).toEqual([did(owner)]);
  });
});

describe('the curator as a participant agent', () => {
  const participantRows = async (agent: any, id: string) =>
    (await rows(agent, id)).filter((row) => row.includes(` ${DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT} `));

  it('is added when the registration goes ahead, and not when it is refused', async () => {
    for (const taken of [true, false]) {
      const id = `member-${taken}`;
      const { agent, chain, sent } = await nodeWithOwnerlessGraph(id, 1);
      if (taken) await registerAs(chain, STRANGER, id, 1);
      sent.mockClear();
      const attempt = agent.registerContextGraph(id, { callerAgentAddress: MEMBER });
      if (taken) {
        await expect(attempt).rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN' });
        expect(await participantRows(agent, id)).toEqual([]);
      } else {
        await attempt;
        expect(sent.mock.calls[0]![0].participantAgents).toEqual([MEMBER]);
        expect(await participantRows(agent, id)).toEqual([`${contextGraphMetaUri(id)} ${DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT} "${MEMBER}"`]);
      }
    }
  });
});
