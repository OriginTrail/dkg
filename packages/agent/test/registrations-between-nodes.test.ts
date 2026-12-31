// SPDX-License-Identifier: Apache-2.0
/**
 * A private graph takes only the registration of its own owner, between real
 * nodes: a registration on chain commits no more than the hash of a name, so the
 * chain may have one that another wallet made, public or private.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_SWM_SENDER_KEY } from '@origintrail-official/dkg-core';
import {
  admitMember, askSync, followPublicGraph, graphsHolding, observeRegistration, publicGraph, registerName, shareDigests, shareText,
  shareTraffic, statement, textsRead, type RuleNode,
} from './_helpers/graph-rule-nodes.js';
import {
  connect, eventually, messengerOf, shareKeyWith, sharedChain, startNode, stopNodes,
} from './_helpers/listed-member-nodes.js';

const PUBLIC = 0;
const PRIVATE = 1;
const DENIED = '__DKG_SYNC_DENIED__';
const FIRST = 'the first entry of the payroll';
const NEXT = 'the next entry of the payroll';
const REGISTRATIONS = [['public', PUBLIC], ['private, and lists its own agent', PRIVATE]] as const;
const STEPS = [
  { includeSharedMemory: true, phase: 'meta' }, { includeSharedMemory: true, phase: 'data' },
  { includeSharedMemory: false, phase: 'meta' }, { includeSharedMemory: false, phase: 'data' },
] as const;

afterEach(stopNodes, 60_000);

const createPrivate = (owner: RuleNode, id: string) => owner.agent.createContextGraph({
  id, name: 'Payroll', accessPolicy: 1, callerAgentAddress: owner.address,
});
const readShared = (node: RuleNode, id: string, callerAgentAddress = node.address) => textsRead(
  node.agent, { contextGraphId: id, graphSuffix: '_shared_memory', callerAgentAddress },
);
const quoted = (...texts: string[]) => texts.map((text) => `"${text}"`).sort();

/** The peers to which the node sends a content key from now on. */
function keysSentFrom(node: RuleNode): () => string[] {
  const { mock } = vi.spyOn(messengerOf(node.agent), 'sendReliable');
  return () => mock.calls.flatMap(([to, protocol]) => (protocol === PROTOCOL_SWM_SENDER_KEY ? [to] : []));
}

describe.each(REGISTRATIONS)('a private graph that its owner has not registered, when another wallet registers its name as %s', (_as, policy) => {
  /** A private registration lists the other wallet's agents beside the owner's own. */
  const listed = (owner: RuleNode, ...agents: string[]) => (policy === PRIVATE ? [owner.address, ...agents] : []);

  async function namedByAnother() {
    const chain = sharedChain();
    const owner = await startNode('owner', chain);
    const other = await startNode('other', chain);
    await connect(other.agent, owner.agent);
    // The owner's node can find the other agent's key, as it does from a profile.
    await shareKeyWith(owner.agent, other.agent, other.address);
    const secondAgent = (await owner.agent.registerAgent('second')).agentAddress;
    const id = `${owner.address}/payroll`;
    await createPrivate(owner, id);
    await shareText(owner.agent, id, 'first', FIRST);
    expect(await readShared(owner, id, secondAgent)).toEqual([]);
    expect(await askSync(other, owner, id)).toBe(DENIED);
    const register = async () => {
      const onChainId = await registerName(chain, other.wallet.address, id, policy, listed(owner, other.address, secondAgent));
      for (const node of [owner, other]) observeRegistration(node.agent, id, onChainId, other.wallet.address, policy);
      return onChainId;
    };
    return { chain, owner, other, secondAgent, id, register };
  }

  it('gives its content to its owner, and to no other agent on its node', async () => {
    const { owner, secondAgent, id, register } = await namedByAnother();
    await register();
    for (const options of [{}, { graphSuffix: '_shared_memory' }, { includeSharedMemory: true }, { view: 'shared-working-memory' }] as const) {
      expect(await textsRead(owner.agent, { ...options, contextGraphId: id, callerAgentAddress: secondAgent })).toEqual([]);
    }
    expect(await readShared(owner, id)).toEqual(quoted(FIRST));
  });

  it('gives its content to no other node', async () => {
    const { owner, other, id, register } = await namedByAnother();
    await register();
    const [digest] = await shareDigests(owner.agent, id);
    for (const step of STEPS) expect(await askSync(other, owner, id, step)).toBe(DENIED);
    expect(await askSync(other, owner, id, { phase: 'snapshot', snapshotRef: digest })).toBe(DENIED);
  });

  it('keeps the next share of its owner encrypted, and sends its key to nobody else', async () => {
    const { owner, other, id, register } = await namedByAnother();
    const received = await shareTraffic(other.agent, owner.agent, id);
    const keysSent = keysSentFrom(owner);
    await register();
    await shareText(owner.agent, id, 'next', NEXT);
    expect(await readShared(owner, id)).toEqual(quoted(FIRST, NEXT));
    const messages = await eventually(received, (rows) => rows.length > 0);
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) expect(message).not.toContain(NEXT);
    expect(keysSent()).not.toContain(other.agent.peerId);
    expect(await graphsHolding(other.agent, id, NEXT)).toEqual([]);
  });

  it('keeps to its owner when the name was registered before the graph was made', async () => {
    const chain = sharedChain();
    const owner = await startNode('owner', chain);
    const other = await startNode('other', chain);
    await connect(other.agent, owner.agent);
    await shareKeyWith(owner.agent, other.agent, other.address);
    const id = `${owner.address}/payroll`;
    const onChainId = await registerName(chain, other.wallet.address, id, policy, listed(owner, other.address));
    observeRegistration(owner.agent, id, onChainId, other.wallet.address, policy);
    await createPrivate(owner, id);
    const received = await shareTraffic(other.agent, owner.agent, id);
    await shareText(owner.agent, id, 'next', NEXT);
    expect(await readShared(owner, id)).toEqual(quoted(NEXT));
    const messages = await eventually(received, (rows) => rows.length > 0);
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) expect(message).not.toContain(NEXT);
    for (const step of STEPS) expect(await askSync(other, owner, id, step)).toBe(DENIED);
  });

  it('goes on between its owner and a member, both ways, also while the owner is offline', async () => {
    await sharesBetweenOwnerAndMember(async (chain, { owner, member, other }, id) => {
      const onChainId = await registerName(chain, other.wallet.address, id, policy, listed(owner, other.address));
      for (const node of [owner, member]) observeRegistration(node.agent, id, onChainId, other.wallet.address, policy);
    });
  }, 120_000);
});

/** The owner and a member share in turns after `registered`; another node gets none of it. */
async function sharesBetweenOwnerAndMember(
  registered: (chain: ReturnType<typeof sharedChain>, nodes: Record<'owner' | 'member' | 'other', RuleNode>, id: string) => Promise<void>,
): Promise<void> {
  const chain = sharedChain();
  const owner = await startNode('owner', chain);
  const member = await startNode('member', chain);
  const other = await startNode('other', chain);
  for (const node of [member, other]) await connect(node.agent, owner.agent);
  await connect(other.agent, member.agent);
  // Each finds the keys of the others, as it does from their profiles.
  await shareKeyWith(member.agent, owner.agent, owner.address);
  for (const node of [owner, member]) await shareKeyWith(node.agent, other.agent, other.address);
  const id = `${owner.address}/payroll`;
  await createPrivate(owner, id);
  await admitMember(owner, member, id);
  const texts = [FIRST];
  const arrived = async (node: RuleNode) => expect(
    await eventually(() => readShared(node, id), (read) => read.length >= texts.length, 30_000),
  ).toEqual(quoted(...texts));
  const add = async (node: RuleNode, name: string, text: string) => {
    texts.push(text);
    await shareText(node.agent, id, name, text);
  };
  await shareText(owner.agent, id, 'first', FIRST);
  await arrived(member);

  await registered(chain, { owner, member, other }, id);
  const received = await shareTraffic(other.agent, owner.agent, id);
  await add(owner, 'next', NEXT);
  await arrived(member);
  await add(member, 'theirs', 'an entry that the member adds');
  await arrived(owner);
  await owner.agent.stop();
  await add(member, 'alone', 'an entry while the owner is offline');
  await arrived(member);

  for (const message of received()) for (const text of texts) expect(message).not.toContain(text);
  for (const step of STEPS) expect(await askSync(other, member, id, step)).toBe(DENIED);
}

describe('a private graph without a registration', () => {
  it('goes on between its owner and a member, both ways, also while the owner is offline', async () => {
    await sharesBetweenOwnerAndMember(async () => {});
  }, 120_000);
});

describe('a registration that belongs to its graph', () => {
  it('is taken when the owner of a private graph makes it, and the graph stays private', async () => {
    const chain = sharedChain();
    const owner = await startNode('owner', chain);
    const other = await startNode('other', chain);
    await connect(other.agent, owner.agent);
    const id = `${owner.address}/payroll`;
    await createPrivate(owner, id);
    await shareText(owner.agent, id, 'first', FIRST);
    const { onChainId } = await owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address });
    observeRegistration(owner.agent, id, String(onChainId), owner.wallet.address, PRIVATE);
    expect(await owner.agent.getContextGraphOnChainId(id)).toBe(String(onChainId));
    const received = await shareTraffic(other.agent, owner.agent, id);
    await shareText(owner.agent, id, 'next', NEXT);
    expect(await readShared(owner, id)).toEqual(quoted(FIRST, NEXT));
    const messages = await eventually(received, (rows) => rows.length > 0);
    for (const message of messages) expect(message).not.toContain(NEXT);
    expect(await askSync(other, owner, id)).toBe(DENIED);
  });

  it('is taken for a public graph, which every node may read and follow', async () => {
    const chain = sharedChain();
    const owner = await startNode('owner', chain);
    const other = await startNode('other', chain);
    await connect(other.agent, owner.agent);
    const id = `${owner.address}/handbook`;
    const onChainId = await publicGraph(owner, id, ['reports']);
    await followPublicGraph(other, owner, id, onChainId);
    const text = 'a page of the handbook';
    await shareText(owner.agent, id, 'page', text, 'reports');
    expect(await eventually(() => graphsHolding(other.agent, id, text), (graphs) => graphs.length > 0, 30_000)).toHaveLength(1);
    expect(await askSync(other, owner, id)).toContain(statement(text).object);
  });
});
