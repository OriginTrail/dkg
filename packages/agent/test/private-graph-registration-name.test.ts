import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  DKG_ONTOLOGY, PROTOCOL_SWM_SENDER_KEY, SWM_SENDER_KEY_PACKAGE_ACK_TYPE, SWM_SENDER_KEY_PACKAGE_VERSION,
  contextGraphDataUri, contextGraphMetaUri, createOperationContext, encodeSwmSenderKeyPackageAck,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type TripleStore } from '@origintrail-official/dkg-storage';
import { ContextGraphBindingState } from '../src/context-graph-binding-state.js';
import {
  agentsConfirmedByMetadata, isOwnersPrivateRegistration, namedRegistration, ownersOfOpenRegistration, readOpenPrivateRegistrations,
} from '../src/context-graph-own-registration.js';
import { DKGAgent, type AgentKeyRecord } from '../src/index.js';
import { signedPeerWalletsOf } from '../src/private-graph-member-proof.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';

// A registration commits only the hash of a name. A private graph takes the
// registration of its own owner, and its members are the ones that its own
// metadata lists, whichever registrations of its name the chain has.

const OTHER_WALLET = '0x2222222222222222222222222222222222222222';
const SECRET = 'salary-of-the-example-person';
const ON_CHAIN_ID = `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`;
const TAKEN = { code: 'CONTEXT_GRAPH_NAME_TAKEN' };
const UNAVAILABLE = { code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE' };
const PUBLIC = 0;
const PRIVATE = 1;

interface Internals {
  subscribedContextGraphs: Map<string, { onChainId?: string }>;
  applyOnChainContextGraphObservation(observation: object, options: { source: 'event' }): void;
  createContextGraph(options: object): Promise<unknown>;
  registerContextGraph(id: string, options: object): Promise<{ onChainId: string }>;
  ensureRegisteredForPublish(id: string, options: object): Promise<void>;
  getContextGraphOnChainId(id: string): Promise<string | null>;
  isContextGraphPublicOnChain(id: string, ctx: object): Promise<boolean>;
  getContextGraphAgentGateAddresses(id: string): Promise<string[] | null>;
  setContextGraphSubscription(id: string, next: object, options: object): void;
  rehydrateContextGraphsFromDurableState(): Promise<void>;
  rehydrateContextGraphSubscriptions(): Promise<void>;
  readLocalContextGraphRegistrationStatus(id: string): Promise<string | undefined>;
  refreshMetaFromCurator(id: string): Promise<boolean>;
  refreshMetaSyncedFlags(ids: string[]): Promise<void>;
  hasConfirmedMetaState(id: string): Promise<boolean>;
  makeWayForNamedRegistration(id: string, named: string | undefined): Promise<void>;
  getCgMeta(id: string): Promise<object>;
  getContextGraphOnChainPolicy(id: string): Promise<{ accessPolicy?: number }>;
  canReadContextGraph(id: string, options: object): Promise<boolean>;
  authorizeSyncRequest(request: object, peerId: string): Promise<boolean>;
  computeSyncDigest(...fields: unknown[]): Uint8Array;
  isPrivateContextGraph(id: string): Promise<boolean>;
  _resolveCuratedChainKeyContext(
    id: string, subGraphName: undefined, author: string, target: undefined, logPrefix: string,
  ): Promise<object | undefined>;
  resolveWorkspaceAgentRecipientsForCurrentAuthority(input: object): Promise<{
    requiresEncryption: boolean; recipients: { agentAddress: string }[];
  }>;
  share(id: string, quads: object[], options: object): Promise<unknown>;
}

interface TestNode {
  readonly agent: Internals & DKGAgent;
  readonly address: string;
  readonly peerId: string;
  readonly key: AgentKeyRecord['workspaceEncryptionKeys'][number];
  readonly wallet: ethers.Wallet;
  /** What this node put on the gossip topics, and the peers it sent a content key to. */
  readonly gossip: Uint8Array[];
  readonly keysSentTo: string[];
}

/** The saved rows of one node, for the restart tests. */
class SavedRows {
  readonly store = new OxigraphStore() as TripleStore;
  readonly origins: object[] = [];
  readonly rows = new Map<string, { id: string }>();
  readonly config = {
    store: this.store,
    contextGraphSubscriptionStore: {
      loadAll: async () => [...this.rows.values()],
      save: async (row: { id: string }) => { this.rows.set(row.id, { ...row }); },
      delete: async (id: string) => { this.rows.delete(id); },
    },
    contextGraphMembershipStore: {
      loadAll: async () => [],
      upsert: async () => undefined,
      delete: async () => undefined,
      localOrigins: {
        loadLocalOrigins: async () => this.origins,
        recordLocalOrigin: async (record: object) => { this.origins.push(record); },
      },
    },
  };
}

/** The chain with the index of finalized registrations that EVM chains have. */
function indexed(chain: MockChainAdapter): MockChainAdapter {
  const snapshots = async () => {
    const { entries } = await chain.readContextGraphStorageRange({ fromId: 1n, maxIds: 50 });
    return Promise.all(entries.map(async ({ createdAt: _createdAt, ...entry }) => ({
      ...entry, chainId: '20430', governanceContract: `0x${'11'.repeat(20)}`, publishAuthorityAccountId: '0',
      participantAgents: await chain.getContextGraphParticipantAgents(BigInt(entry.contextGraphId)),
      ownershipEra: '1', policyVersion: '1', rosterVersion: '1', sourceBlockNumber: '1', sourceBlockHash: `0x${'33'.repeat(32)}`,
    })));
  };
  return Object.assign(chain, {
    contextGraphAuthorityIndexRevisionReader: {
      resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: async (names: readonly string[]) => new Map(
        (await snapshots()).filter(({ nameHash }) => names.includes(nameHash!)).map((snapshot) => [snapshot.nameHash!, snapshot])),
      readContextGraphAuthorityIndexSnapshots: async (
        ids: readonly string[], options?: { onContextGraphAuthorityProjectionServed?: (served: object) => void },
      ) => {
        options?.onContextGraphAuthorityProjectionServed?.({ source: 'cache', ageMs: 0 });
        return new Map((await snapshots()).filter(({ contextGraphId }) => ids.includes(contextGraphId))
          .map((snapshot) => [snapshot.contextGraphId, snapshot]));
      },
      readContextGraphAuthorityIndexRevisions: async () => new Map(),
      whenIdle: async () => undefined,
    },
  });
}

let peers = 0;
let requests = 0;
const nodes: DKGAgent[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const agent of nodes.splice(0)) await agent.stop().catch(() => undefined);
});

async function startNode(chain: MockChainAdapter, saved?: SavedRows): Promise<TestNode> {
  peers += 1;
  const peerId = `12D3KooWRegistration${peers}`;
  const created = await DKGAgent.create({
    name: `registration-${peers}`, chainAdapter: chain, kaNumberAllocator: makeTestKaNumberAllocator(),
    ...saved?.config,
  } as unknown as Parameters<typeof DKGAgent.create>[0]);
  nodes.push(created);
  const agent = created as unknown as Internals & DKGAgent;
  const gossip: Uint8Array[] = [];
  const keysSentTo: string[] = [];
  const record = await created.registerAgent('owner');
  Object.assign(agent, {
    defaultAgentAddress: record.agentAddress,
    node: { peerId, libp2p: { getPeers: () => [], getConnections: () => [] }, stop: async () => undefined },
    gossip: {
      subscribe: vi.fn(), unsubscribe: vi.fn(), onMessage: vi.fn(), offMessage: vi.fn(), getSubscribers: () => [],
      publish: async (_topic: string, data: Uint8Array) => { gossip.push(data); },
    },
    messenger: {
      sendReliable: async (to: string, protocol: string) => {
        if (protocol === PROTOCOL_SWM_SENDER_KEY) keysSentTo.push(to);
        return {
          delivered: true, attempts: 1, messageId: `message-${keysSentTo.length}`,
          response: encodeSwmSenderKeyPackageAck({
            version: SWM_SENDER_KEY_PACKAGE_VERSION, type: SWM_SENDER_KEY_PACKAGE_ACK_TYPE, accepted: true,
          }),
        };
      },
    },
  });
  return { agent, address: record.agentAddress, peerId, key: record.workspaceEncryptionKeys[0]!, wallet: new ethers.Wallet(record.privateKey!), gossip, keysSentTo };
}

/** The same node after a restart: its saved rows and its own agent. */
async function restart(node: TestNode, chain: MockChainAdapter, saved: SavedRows): Promise<TestNode> {
  const restarted = await startNode(chain, saved);
  const agentsOf = (agent: DKGAgent) => (agent as unknown as { localAgents: Map<string, unknown> }).localAgents;
  for (const [address, record] of agentsOf(node.agent)) agentsOf(restarted.agent).set(address, record);
  Object.assign(restarted.agent, { defaultAgentAddress: node.address });
  return restarted;
}

/** Whether `node` answers a signed request of `requester`, from its own peer, for the shared memory of a graph. */
async function answersSync(node: TestNode, requester: TestNode, contextGraphId: string): Promise<boolean> {
  requests += 1;
  const request = {
    contextGraphId, offset: 0, limit: 10, includeSharedMemory: true, targetPeerId: node.peerId,
    requesterPeerId: requester.peerId, requestId: `request-${requests}`, issuedAtMs: Date.now(), requesterIdentityId: '0',
    requesterAgentAddress: requester.address,
  };
  const digest = node.agent.computeSyncDigest(
    request.contextGraphId, request.offset, request.limit, request.includeSharedMemory, request.targetPeerId,
    request.requesterPeerId, request.requestId, request.issuedAtMs, request.requesterAgentAddress,
  );
  const signature = ethers.Signature.from(await requester.wallet.signMessage(digest));
  return node.agent.authorizeSyncRequest(
    { ...request, requesterSignatureR: signature.r, requesterSignatureVS: signature.yParityAndS }, requester.peerId,
  );
}

/** Replace one fact in the graph's own metadata on a node. */
async function setOwnFact(node: TestNode, id: string, predicate: string, value: string): Promise<void> {
  const [subject, graph] = [contextGraphDataUri(id), contextGraphMetaUri(id)];
  await node.agent.store.deleteByPattern({ subject, predicate, graph });
  await node.agent.store.insert([{ subject, predicate, object: `"${value}"`, graph }]);
}

/** Lets `reader` find the encryption key of each of `others`, as an agent profile does. */
async function shareProfiles(reader: TestNode, ...others: TestNode[]): Promise<void> {
  await reader.agent.store.insert(others.flatMap((other) => Object.entries({
    publicEncryptionKey: other.key.publicEncryptionKey,
    encryptionKeyAlgorithm: other.key.encryptionKeyAlgorithm,
    encryptionKeyProof: other.key.encryptionKeyProof,
    peerId: other.peerId,
  }).map(([name, value]) => ({
    subject: `did:dkg:agent:${other.address}`, predicate: `https://dkg.network/ontology#${name}`,
    object: JSON.stringify(value), graph: 'urn:example:profiles',
  }))));
}

async function registerAs(
  chain: MockChainAdapter, wallet: string, id: string, accessPolicy: 0 | 1, participantAgents: string[],
): Promise<string> {
  const own = chain.signerAddress;
  Object.assign(chain, { signerAddress: wallet });
  try {
    const registration = await chain.createOnChainContextGraph({
      accessPolicy, publishPolicy: 1, nameHash: ethers.id(id), participantAgents,
    });
    return registration.contextGraphId.toString();
  } finally {
    Object.assign(chain, { signerAddress: own });
  }
}

function seeRegistration(
  node: TestNode, id: string, onChainId: string, accessPolicy: 0 | 1, owner: string, block = 5,
): void {
  node.agent.applyOnChainContextGraphObservation({
    contextGraphId: onChainId, owner, accessPolicy, publishPolicy: 1, nameHash: ethers.id(id), observedAtBlock: block,
  }, { source: 'event' });
}

const createPrivate = (node: TestNode, id: string, ...others: TestNode[]) => node.agent.createContextGraph({
  id, name: id, callerAgentAddress: node.address, accessPolicy: PRIVATE,
  allowedAgents: [node.address, ...others.map((other) => other.address)],
});

const recipientsOf = async (node: TestNode, id: string) => {
  const resolution = await node.agent.resolveWorkspaceAgentRecipientsForCurrentAuthority({ contextGraphId: id });
  expect(resolution.requiresEncryption).toBe(true);
  return resolution.recipients.map((recipient) => recipient.agentAddress).sort();
};

let shares = 0;
/** Share once, and return the bytes that went out. */
async function shareSecret(node: TestNode, id: string): Promise<string> {
  shares += 1;
  node.gossip.length = 0;
  await node.agent.share(id, [{
    subject: `urn:example:person:${shares}`, predicate: 'urn:example:salary', object: `"${SECRET}"`, graph: '',
  }], { callerAgentAddress: node.address });
  expect(node.gossip).toHaveLength(1);
  return new TextDecoder().decode(node.gossip[0]);
}

describe('a private graph whose name another wallet registered', () => {
  describe.each([['public', PUBLIC], ['private, with its own agent', PRIVATE]] as const)('as %s', (_label, policy) => {
    async function takenName(options: { createFirst?: boolean; saved?: SavedRows } = {}) {
      const chain = new MockChainAdapter();
      const owner = await startNode(chain, options.saved);
      const other = await startNode(chain);
      await shareProfiles(owner, other);
      const id = `${owner.address}/payroll`;
      const create = () => createPrivate(owner, id);
      if (options.createFirst !== false) await create();
      const onChainId = await registerAs(
        chain, OTHER_WALLET, id, policy, policy === PRIVATE ? [other.address, owner.address] : [],
      );
      return { chain, owner, other, id, onChainId, create };
    }

    async function expectOwnerUnaffected(owner: TestNode, id: string): Promise<void> {
      await expect(shareSecret(owner, id)).resolves.not.toContain(SECRET);
      expect(owner.keysSentTo).toEqual([]);
      await expect(recipientsOf(owner, id)).resolves.toEqual([owner.address]);
      await expect(owner.agent.getContextGraphAgentGateAddresses(id)).resolves.toEqual([owner.address]);
      await expect(owner.agent.isContextGraphPublicOnChain(id, {})).resolves.toBe(false);
      await expect(owner.agent.getContextGraphOnChainId(id)).resolves.toBeNull();
      expect(owner.agent.subscribedContextGraphs.get(id)?.onChainId).toBeUndefined();
    }

    it('gives its content to its own agent, and to no other agent on the node or on another one', async () => {
      const { owner, other, id, onChainId } = await takenName();
      const second = await owner.agent.registerAgent('second');
      for (const seen of [false, true]) {
        if (seen) seeRegistration(owner, id, onChainId, policy, OTHER_WALLET);
        await expect(owner.agent.canReadContextGraph(id, { callerAgentAddress: owner.address })).resolves.toBe(true);
        await expect(owner.agent.canReadContextGraph(id, { callerAgentAddress: second.agentAddress })).resolves.toBe(false);
        await expect(owner.agent.canReadContextGraph(id, { callerAgentAddress: other.address })).resolves.toBe(false);
        await expect(answersSync(owner, { ...owner, peerId: 'another-node-of-the-owner' }, id)).resolves.toBe(true);
        await expect(answersSync(owner, other, id)).resolves.toBe(false);
      }
    });

    it('keeps what its owner shares encrypted, for its own members only', async () => {
      const { owner, id, onChainId } = await takenName();
      await expectOwnerUnaffected(owner, id);
      seeRegistration(owner, id, onChainId, policy, OTHER_WALLET);
      await expectOwnerUnaffected(owner, id);
    });

    it('does so when the registration was seen before the graph was created', async () => {
      const { owner, id, onChainId, create } = await takenName({ createFirst: false });
      seeRegistration(owner, id, onChainId, policy, OTHER_WALLET);
      await create();
      await expectOwnerUnaffected(owner, id);
    });

    it('does so after a restart with that number in the saved row', async () => {
      const saved = new SavedRows();
      const { chain, owner, id, onChainId } = await takenName({ saved });
      saved.rows.set(id, { ...saved.rows.get(id), id, name: id, subscribed: true, synced: true, syncScoped: false, onChainId } as { id: string });
      const restarted = await restart(owner, chain, saved);
      await restarted.agent.rehydrateContextGraphsFromDurableState();
      expect(restarted.agent.subscribedContextGraphs.has(id)).toBe(true);
      expect(restarted.agent.subscribedContextGraphs.get(id)?.onChainId).toBeUndefined();
      await expect(restarted.agent.isContextGraphPublicOnChain(id, {})).resolves.toBe(false);
      await expect(restarted.agent.getContextGraphAgentGateAddresses(id)).resolves.toEqual([owner.address]);
    });

    it('is neither published into nor registered under that number', async () => {
      const { owner, id, onChainId } = await takenName();
      const options = { callerAgentAddress: owner.address };
      seeRegistration(owner, id, onChainId, policy, OTHER_WALLET);
      await expect(owner.agent.ensureRegisteredForPublish(id, options)).rejects.toMatchObject(TAKEN);
      await expect(owner.agent.registerContextGraph(id, options)).rejects.toMatchObject(TAKEN);
      await expect(owner.agent.readLocalContextGraphRegistrationStatus(id)).resolves.toBe('unregistered');
      await expectOwnerUnaffected(owner, id);
    });

    it('does not take that number for the outcome of its own unfinished registration', async () => {
      const { owner, id, onChainId } = await takenName();
      await setOwnFact(owner, id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'pending');
      await expect(owner.agent.getContextGraphOnChainId(id)).resolves.toBeNull();
      seeRegistration(owner, id, onChainId, policy, OTHER_WALLET);
      await expect(owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address })).rejects.toMatchObject(TAKEN);
      await expect(shareSecret(owner, id)).rejects.toMatchObject(UNAVAILABLE);
      expect(owner.gossip).toEqual([]);
      await expect(owner.agent.readLocalContextGraphRegistrationStatus(id)).resolves.toBe('pending');
      expect(owner.agent.subscribedContextGraphs.get(id)?.onChainId).toBeUndefined();
    });
  });

  it('takes a registration of its own wallet with only the agents that its own metadata lists', async () => {
    const chain = new MockChainAdapter();
    const owner = await startNode(chain);
    const other = await startNode(chain);
    const id = `${owner.address}/payroll`;
    await createPrivate(owner, id);
    const onChainId = await registerAs(chain, owner.address, id, PRIVATE, [owner.address, other.address]);
    seeRegistration(owner, id, onChainId, PRIVATE, owner.address);
    await expect(owner.agent.getContextGraphOnChainId(id)).resolves.toBe(onChainId);
    await expect(shareSecret(owner, id)).resolves.not.toContain(SECRET);
    await expect(recipientsOf(owner, id)).resolves.toEqual([owner.address]);
    await expect(owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address })).rejects.toMatchObject(TAKEN);
  });

  describe('that was transferred to the owner', () => {
    const AUTHORITY = '0x3333333333333333333333333333333333333333';
    /** Another wallet makes it with this publish authority and transfers it to the owner. */
    const transferred = async (publishAuthority: (owner: TestNode, chain: MockChainAdapter) => string) => {
      const chain = new MockChainAdapter();
      const owner = await startNode(chain);
      const id = `${owner.address}/payroll`;
      await createPrivate(owner, id);
      const own = chain.signerAddress;
      Object.assign(chain, { signerAddress: OTHER_WALLET });
      const { contextGraphId } = await chain.createOnChainContextGraph({
        accessPolicy: 1, publishPolicy: 0, publishAuthority: publishAuthority(owner, chain), nameHash: ethers.id(id), participantAgents: [owner.address],
      });
      Object.assign(chain, { signerAddress: own });
      await chain.__transferContextGraphOwnership(contextGraphId, owner.address);
      const register = (options: object = {}) => owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address, ...options });
      return { chain, owner, id, onChainId: contextGraphId.toString(), register };
    };

    it('is not taken while another wallet is its publish authority', async () => {
      const { owner, id, register } = await transferred(() => AUTHORITY);
      await expect(register()).rejects.toMatchObject(TAKEN);
      await expect(register()).rejects.toThrow(`names ${AUTHORITY} as its publish authority`);
      await expect(owner.agent.readLocalContextGraphRegistrationStatus(id)).resolves.toBe('unregistered');
    });

    it.each([
      ['its curator', (owner: TestNode) => owner.address],
      ['the wallet that registers for it', (_owner: TestNode, chain: MockChainAdapter) => chain.signerAddress],
    ])('is taken when its publish authority is %s', async (_label, authority) => {
      const { onChainId, register } = await transferred(authority);
      await expect(register()).resolves.toMatchObject({ onChainId, alreadyOnChain: true });
    });

    it('is taken when the owner of the publishing account of the graph is its publish authority', async () => {
      const { chain, owner, id, onChainId, register } = await transferred(() => AUTHORITY);
      const accountOwner = vi.spyOn(chain, 'getPublishingConvictionAccountOwner').mockImplementation(async (account) => (
        account === 5n ? AUTHORITY : OTHER_WALLET));
      await setOwnFact(owner, id, DKG_ONTOLOGY.DKG_PUBLISH_AUTHORITY_ACCOUNT_ID, '6');
      await expect(register()).rejects.toMatchObject(TAKEN);
      accountOwner.mockRejectedValueOnce(new Error('chain unavailable'));
      await expect(register()).rejects.toMatchObject(UNAVAILABLE);
      await setOwnFact(owner, id, DKG_ONTOLOGY.DKG_PUBLISH_AUTHORITY_ACCOUNT_ID, '5');
      await expect(register()).resolves.toMatchObject({ onChainId, alreadyOnChain: true });
    });
  });

  it('finds the registration that it sent itself, when the answer to it was lost', async () => {
    const chain = new MockChainAdapter();
    const owner = await startNode(chain);
    const id = `${owner.address}/payroll`;
    await createPrivate(owner, id);
    await setOwnFact(owner, id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'pending');
    await expect(owner.agent.getContextGraphOnChainId(id)).resolves.toBeNull();
    const onChainId = await registerAs(chain, chain.signerAddress, id, PRIVATE, [owner.address]);
    await expect(owner.agent.getContextGraphOnChainId(id)).resolves.toBe(onChainId);
    expect(owner.agent.subscribedContextGraphs.get(id)?.onChainId).toBe(onChainId);
  });

  it('takes the registration that its own metadata names, also from another wallet', async () => {
    const chain = new MockChainAdapter();
    const owner = await startNode(chain);
    const id = `${owner.address}/payroll`;
    await createPrivate(owner, id);
    const onChainId = await registerAs(chain, OTHER_WALLET, id, PRIVATE, [owner.address]);
    seeRegistration(owner, id, onChainId, PRIVATE, OTHER_WALLET);
    await expect(owner.agent.getContextGraphOnChainId(id)).resolves.toBeNull();
    await setOwnFact(owner, id, ON_CHAIN_ID, onChainId);
    await setOwnFact(owner, id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered');
    await expect(owner.agent.getContextGraphOnChainId(id)).resolves.toBe(onChainId);
  });

  it('reads its own state again at first use, when that failed at the start', async () => {
    const chain = new MockChainAdapter();
    const saved = new SavedRows();
    const owner = await startNode(chain, saved);
    const ids = ['open', 'registered'].map((name) => `${owner.address}/${name}`) as [string, string];
    for (const id of ids) await createPrivate(owner, id);
    const { onChainId } = await owner.agent.registerContextGraph(ids[1], { callerAgentAddress: owner.address });
    const restarted = await restart(owner, chain, saved);
    const query = saved.store.query.bind(saved.store);
    const failing = vi.spyOn(saved.store, 'query').mockImplementation(async (sparql, options) => {
      if (options?.source === 'agent.contextGraph.openPrivateRegistrations') throw new Error('store unavailable');
      return query(sparql, options);
    });
    await restarted.agent.rehydrateContextGraphsFromDurableState();
    await expect(restarted.agent.getContextGraphOnChainId(ids[1])).rejects.toThrow('store unavailable');
    failing.mockRestore();
    await restarted.agent.rehydrateContextGraphSubscriptions();
    await expect(restarted.agent.getContextGraphOnChainId(ids[1])).resolves.toBe(onChainId);
    await expect(restarted.agent.getContextGraphOnChainId(ids[0])).resolves.toBeNull();
    const own = await registerAs(chain, chain.signerAddress, ids[0], PRIVATE, [owner.address]);
    seeRegistration(restarted, ids[0], own, PRIVATE, chain.signerAddress);
    await expect(restarted.agent.getContextGraphOnChainId(ids[0])).resolves.toBe(own);
  });

  it.each([['public', PUBLIC], ['private', PRIVATE]] as const)(
    'keeps to its own members when it is saved as registered with a %s registration of another wallet', async (_label, policy) => {
      const chain = new MockChainAdapter();
      const saved = new SavedRows();
      const owner = await startNode(chain, saved);
      const other = await startNode(chain);
      await shareProfiles(owner, other);
      const id = `${owner.address}/payroll`;
      await createPrivate(owner, id);
      const onChainId = await registerAs(chain, OTHER_WALLET, id, policy, policy === PRIVATE ? [other.address, owner.address] : []);
      await setOwnFact(owner, id, ON_CHAIN_ID, onChainId);
      await setOwnFact(owner, id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered');
      const restarted = await restart(owner, chain, saved);
      await restarted.agent.rehydrateContextGraphsFromDurableState();
      seeRegistration(restarted, id, onChainId, policy, OTHER_WALLET);
      await expect(restarted.agent.getContextGraphOnChainId(id)).resolves.toBe(onChainId);
      if (policy === PUBLIC) {
        await expect(recipientsOf(restarted, id)).rejects.toMatchObject(UNAVAILABLE);
      } else {
        await expect(recipientsOf(restarted, id)).resolves.toEqual([owner.address]);
      }
      await expect(restarted.agent.canReadContextGraph(id, { callerAgentAddress: other.address })).resolves.toBe(false);
      await expect(answersSync(restarted, other, id)).resolves.toBe(false);
    },
  );

  it.each([
    ['public registration of another wallet', PUBLIC, OTHER_WALLET, { kind: 'unavailable', detail: expect.stringContaining('create the graph under another id') }],
    ['private registration of another wallet', PRIVATE, OTHER_WALLET, { kind: 'private', participantAgents: ['owner'] }],
    ['public registration of its owner', PUBLIC, 'owner', { kind: 'public' }],
    ['private registration of its owner', PRIVATE, 'owner', { kind: 'private', participantAgents: ['other', 'owner'] }],
  ] as const)('follows the same rule in the index of finalized registrations, with a %s', async (_label, policy, by, expected) => {
    const chain = indexed(new MockChainAdapter());
    const saved = new SavedRows();
    const first = await startNode(chain, saved);
    const other = await startNode(chain);
    const named: Record<string, string> = { owner: first.address, other: other.address };
    const id = `${first.address}/payroll`;
    await createPrivate(first, id);
    const onChainId = await registerAs(chain, named[by] ?? by, id, policy, policy === PRIVATE ? [other.address, first.address] : []);
    await setOwnFact(first, id, ON_CHAIN_ID, onChainId);
    await setOwnFact(first, id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered');
    const owner = await restart(first, chain, saved);
    await owner.agent.rehydrateContextGraphsFromDurableState();
    for (const authorityReadMode of ['finalized-index', 'live-current'] as const) {
      const answer = await owner.agent.resolveRegisteredContextGraphAuthority(id, { authorityReadMode });
      expect(answer).toMatchObject({ kind: expected.kind, onChainId: BigInt(onChainId), ...('detail' in expected && { detail: expected.detail }) });
      if (answer.kind === 'private') {
        const agents = 'participantAgents' in expected ? expected.participantAgents.map((name) => named[name]) : [];
        expect([...answer.participantAgents].sort()).toEqual(agents.sort());
      }
    }
  });

  it('is public with the public registration of its owner, also over an older policy in its own metadata', async () => {
    const chain = new MockChainAdapter();
    const saved = new SavedRows();
    const owner = await startNode(chain, saved);
    const other = await startNode(chain);
    const id = `${owner.address}/handbook`;
    await createPrivate(owner, id);
    const onChainId = await registerAs(chain, owner.address, id, PUBLIC, []);
    await setOwnFact(owner, id, ON_CHAIN_ID, onChainId);
    await setOwnFact(owner, id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered');
    const restarted = await restart(owner, chain, saved);
    await restarted.agent.rehydrateContextGraphsFromDurableState();
    seeRegistration(restarted, id, onChainId, PUBLIC, owner.address);
    await expect(restarted.agent.canReadContextGraph(id, { callerAgentAddress: other.address })).resolves.toBe(true);
    await expect(restarted.agent.getContextGraphOnChainPolicy(id)).resolves.toMatchObject({ accessPolicy: PUBLIC });
    await expect(restarted.agent.isContextGraphPublicOnChain(id, {})).resolves.toBe(true);
  });

  it('asks to try again while the owner of a public registration cannot be read', async () => {
    const chain = new MockChainAdapter();
    const saved = new SavedRows();
    const first = await startNode(chain, saved);
    const id = `${first.address}/handbook`;
    await createPrivate(first, id);
    const onChainId = await registerAs(chain, first.address, id, PUBLIC, []);
    await setOwnFact(first, id, ON_CHAIN_ID, onChainId);
    await setOwnFact(first, id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered');
    const read = vi.spyOn(chain, 'readContextGraphStorageRange').mockRejectedValue(new Error('chain unavailable'));
    const owner = await restart(first, chain, saved);
    await owner.agent.rehydrateContextGraphsFromDurableState();
    await expect(owner.agent.resolveRegisteredContextGraphAuthority(id))
      .resolves.toMatchObject({ kind: 'unavailable', detail: expect.stringMatching(/owner of the registration could not be read; try again/) });
    read.mockRestore();
    await expect(owner.agent.resolveRegisteredContextGraphAuthority(id)).resolves.toMatchObject({ kind: 'public' });
  });

  describe('with a list of members and no access policy, as older versions left it', () => {
    /** The graph on the node that created it and on another one, registered as public by an earlier wallet of its owner. */
    const older = async (declaredIn: 'the shared graph' | 'its own metadata' | 'no graph') => {
      const chain = new MockChainAdapter();
      const saved = new SavedRows();
      const first = await startNode(chain, saved);
      const reader = await startNode(chain);
      const id = `${first.address}/handbook`;
      if (declaredIn !== 'the shared graph') await createPrivate(first, id, reader);
      else {
        await first.agent.createContextGraph({ id, name: id, callerAgentAddress: first.address });
        await first.agent.store.insert([first, reader].map((node) => ({
          subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${node.address}"`, graph: contextGraphMetaUri(id),
        })));
        await first.agent.store.deleteByPattern({ graph: contextGraphMetaUri(id), predicate: DKG_ONTOLOGY.RDF_TYPE });
      }
      await first.agent.store.deleteByPattern({ subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY });
      if (declaredIn === 'no graph') await first.agent.store.deleteByPattern({ subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.RDF_TYPE });
      await setOwnFact(first, id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered');
      const onChainId = await registerAs(chain, OTHER_WALLET, id, PUBLIC, []);
      const owner = await restart(first, chain, saved);
      await owner.agent.rehydrateContextGraphsFromDurableState();
      const graph = contextGraphMetaUri(id);
      const rows = await owner.agent.store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
      if (rows.type !== 'bindings') throw new Error('expected rows');
      await reader.agent.store.insert(rows.bindings.map((row) => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph })));
      if (declaredIn === 'the shared graph') {
        await reader.agent.store.insert([{
          subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: contextGraphDataUri('ontology'),
        }]);
      }
      reader.agent.setContextGraphSubscription(id, { name: id, subscribed: true, synced: true, metaSynced: true }, { persist: false });
      for (const node of [owner, reader]) seeRegistration(node, id, onChainId, PUBLIC, OTHER_WALLET);
      return { id, nodes: [owner, reader] };
    };

    it('stays public when it is defined as a public graph', async () => {
      const { id, nodes: both } = await older('the shared graph');
      for (const node of both) {
        await expect(node.agent.resolveRegisteredContextGraphAuthority(id)).resolves.toMatchObject({ kind: 'public' });
        await expect(node.agent.canReadContextGraph(id, { callerAgentAddress: OTHER_WALLET })).resolves.toBe(true);
        await expect(node.agent.isContextGraphPublicOnChain(id, {})).resolves.toBe(true);
        await expect(shareSecret(node, id)).resolves.toContain(SECRET);
      }
    });

    it.each(['its own metadata', 'no graph'] as const)('stays private when %s defines it', async (declaredIn) => {
      const { id, nodes: both } = await older(declaredIn);
      for (const node of both) {
        await expect(node.agent.canReadContextGraph(id, { callerAgentAddress: OTHER_WALLET })).resolves.toBe(false);
        await expect(node.agent.isContextGraphPublicOnChain(id, {})).resolves.toBe(false);
        await expect(shareSecret(node, id).catch((error: Error) => error.message)).resolves.not.toContain(SECRET);
      }
    });
  });

  it('stays private on the node that created it, without a policy row, beside a public registration that was transferred to its owner', async () => {
    const chain = new MockChainAdapter();
    const saved = new SavedRows();
    const first = await startNode(chain, saved);
    const other = await startNode(chain);
    await shareProfiles(first, other);
    const id = `${first.address}/payroll`;
    await createPrivate(first, id);
    await first.agent.store.deleteByPattern({ graph: contextGraphMetaUri(id), predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY });
    const owner = { ...await restart(first, chain, saved), address: first.address };
    await owner.agent.rehydrateContextGraphsFromDurableState();
    owner.agent.setContextGraphSubscription(id, { name: id, subscribed: true, synced: true, metaSynced: true }, { persist: false });
    const onChainId = await registerAs(chain, OTHER_WALLET, id, PUBLIC, []);
    await chain.__transferContextGraphOwnership(BigInt(onChainId), first.address);
    seeRegistration(owner, id, onChainId, PUBLIC, first.address);
    await expect(shareSecret(owner, id).catch((error: Error) => error.message)).resolves.not.toContain(SECRET);
    await expect(owner.agent.canReadContextGraph(id, { callerAgentAddress: other.address })).resolves.toBe(false);
    await expect(owner.agent.isContextGraphPublicOnChain(id, {})).resolves.toBe(false);
  });

  it.each([['can be read', true], ['cannot be read', false]] as const)(
    'keeps to its own members after a restart with a saved number whose owner is not known and %s', async (_label, readable) => {
      const chain = new MockChainAdapter();
      const saved = new SavedRows();
      const owner = await startNode(chain, saved);
      const other = await startNode(chain);
      await shareProfiles(owner, other);
      const id = `${owner.address}/payroll`;
      await createPrivate(owner, id);
      const onChainId = await registerAs(chain, OTHER_WALLET, id, PRIVATE, [other.address, owner.address]);
      await setOwnFact(owner, id, ON_CHAIN_ID, onChainId);
      await setOwnFact(owner, id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered');
      const read = vi.spyOn(chain, 'readContextGraphStorageRange');
      if (!readable) read.mockRejectedValue(new Error('chain unavailable'));
      const restarted = await restart(owner, chain, saved);
      await restarted.agent.rehydrateContextGraphsFromDurableState();
      await expect(recipientsOf(restarted, id)).resolves.toEqual([owner.address]);
      await expect(answersSync(restarted, other, id)).resolves.toBe(false);
    },
  );

  it.each([['public', PUBLIC], ['private', PRIVATE]] as const)(
    'stays private when its metadata has members but no policy, with a %s registration of another wallet', async (_label, policy) => {
      const chain = new MockChainAdapter();
      const saved = new SavedRows();
      const first = await startNode(chain, saved);
      const other = await startNode(chain);
      await shareProfiles(first, other);
      const id = `${first.address}/payroll`;
      await createPrivate(first, id);
      await first.agent.store.deleteByPattern({ graph: contextGraphMetaUri(id), predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY });
      const owner = await restart(first, chain, saved);
      await owner.agent.rehydrateContextGraphsFromDurableState();
      owner.agent.setContextGraphSubscription(id, { name: id, subscribed: true, synced: true, metaSynced: true }, { persist: false });
      await expect(shareSecret(owner, id)).resolves.not.toContain(SECRET);
      const onChainId = await registerAs(chain, OTHER_WALLET, id, policy, policy === PRIVATE ? [other.address, owner.address] : []);
      seeRegistration(owner, id, onChainId, policy, OTHER_WALLET);
      await expect(owner.agent.resolveActivePublicContextGraphChainProof(id, createOperationContext('init')))
        .resolves.not.toMatchObject({ state: 'public' });
      await expect(shareSecret(owner, id).catch((error: Error) => error.message)).resolves.not.toContain(SECRET);
      expect(owner.keysSentTo).not.toContain(other.peerId);
      await expect(answersSync(owner, other, id)).resolves.toBe(false);
    },
  );

  it('leaves a public graph with its registration, whoever made it', async () => {
    const chain = new MockChainAdapter();
    const owner = await startNode(chain);
    const id = `${owner.address}/handbook`;
    await owner.agent.createContextGraph({ id, name: id, callerAgentAddress: owner.address });
    const onChainId = await registerAs(chain, OTHER_WALLET, id, PUBLIC, []);
    seeRegistration(owner, id, onChainId, PUBLIC, OTHER_WALLET);
    expect(owner.agent.subscribedContextGraphs.get(id)?.onChainId).toBe(onChainId);
    await expect(owner.agent.isContextGraphPublicOnChain(id, {})).resolves.toBe(true);
    await expect(owner.agent.resolveActivePublicContextGraphChainProof(id, createOperationContext('init')))
      .resolves.toEqual({ state: 'public' });
    await expect(shareSecret(owner, id)).resolves.toContain(SECRET);
  });

  it('takes its own registration, also when the chain event arrives first', async () => {
    const chain = new MockChainAdapter();
    const owner = await startNode(chain);
    const id = `${owner.address}/payroll`;
    await createPrivate(owner, id);
    const register = chain.createOnChainContextGraph.bind(chain);
    vi.spyOn(chain, 'createOnChainContextGraph').mockImplementation(async (params) => {
      const registration = await register(params);
      seeRegistration(owner, id, registration.contextGraphId.toString(), PRIVATE, chain.signerAddress);
      return registration;
    });
    const { onChainId } = await owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address });
    await expect(owner.agent.getContextGraphOnChainId(id)).resolves.toBe(onChainId);
    expect(owner.agent.subscribedContextGraphs.get(id)?.onChainId).toBe(onChainId);
    await expect(owner.agent.readLocalContextGraphRegistrationStatus(id)).resolves.toBe('registered');
    await expect(shareSecret(owner, id)).resolves.not.toContain(SECRET);
  });

  it('takes the registration that another node with its wallet made', async () => {
    const chain = new MockChainAdapter();
    const owner = await startNode(chain);
    const id = `${owner.address}/payroll`;
    await createPrivate(owner, id);
    const onChainId = await registerAs(chain, chain.signerAddress, id, PRIVATE, [owner.address]);
    seeRegistration(owner, id, onChainId, PRIVATE, chain.signerAddress);
    await owner.agent.ensureRegisteredForPublish(id, { callerAgentAddress: owner.address });
    await expect(owner.agent.getContextGraphOnChainId(id)).resolves.toBe(onChainId);
    await expect(owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address }))
      .resolves.toMatchObject({ onChainId, alreadyOnChain: true });
    await expect(owner.agent.readLocalContextGraphRegistrationStatus(id)).resolves.toBe('registered');
  });
});

describe('a member of a private graph whose name another wallet registered', () => {
  /** A member that holds the owner's metadata, as an approved join delivers it. */
  async function memberOfPayroll() {
    const chain = new MockChainAdapter();
    const owner = await startNode(chain);
    const member = await startNode(chain);
    const other = await startNode(chain);
    await shareProfiles(owner, member, other);
    await shareProfiles(member, owner, other);
    const id = `${owner.address}/payroll`;
    await createPrivate(owner, id, member);
    const copyMetadata = async () => {
      const graph = contextGraphMetaUri(id);
      const rows = await owner.agent.store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
      if (rows.type !== 'bindings') throw new Error('expected rows');
      await member.agent.store.deleteByPattern({ graph });
      await member.agent.store.insert(rows.bindings.map((row) => ({
        subject: row['s']!, predicate: row['p']!, object: row['o']!, graph,
      })));
      return true;
    };
    await copyMetadata();
    member.agent.setContextGraphSubscription(
      id, { name: id, subscribed: true, synced: true, metaSynced: true }, { persist: false },
    );
    const refresh = vi.spyOn(member.agent, 'refreshMetaFromCurator').mockResolvedValue(false);
    return { chain, owner, member, other, id, copyMetadata, refresh };
  }

  it.each([['is public', PUBLIC], ['leaves the member out', PRIVATE]] as const)(
    'goes on for its own members while the only registration %s', async (_label, policy) => {
      const { chain, owner, member, other, id, copyMetadata, refresh } = await memberOfPayroll();
      const members = [owner.address, member.address].sort();
      const onChainId = await registerAs(chain, OTHER_WALLET, id, policy, policy === PRIVATE ? [other.address, owner.address] : []);
      seeRegistration(member, id, onChainId, policy, OTHER_WALLET);
      await expect(shareSecret(member, id)).resolves.not.toContain(SECRET);
      await expect(recipientsOf(member, id)).resolves.toEqual(members);
      expect(member.keysSentTo).not.toContain(other.peerId);
      expect(member.agent.subscribedContextGraphs.get(id)?.onChainId).toBeUndefined();
      await expect(member.agent.getContextGraphOnChainId(id)).resolves.toBeNull();
      await expect(member.agent.isContextGraphPublicOnChain(id, {})).resolves.toBe(false);
      await expect(member.agent.getContextGraphOnChainPolicy(id)).resolves.not.toHaveProperty('accessPolicy');
      await expect(member.agent.canReadContextGraph(id, { callerAgentAddress: member.address })).resolves.toBe(true);
      await expect(member.agent.canReadContextGraph(id, { callerAgentAddress: other.address })).resolves.toBe(false);
      await expect(answersSync(member, owner, id)).resolves.toBe(true);
      await expect(answersSync(member, other, id)).resolves.toBe(false);
      expect(refresh).toHaveBeenCalledWith(id);

      // Once the owner's metadata names its own registration, the member takes that one.
      const own = await registerAs(chain, chain.signerAddress, id, PRIVATE, members);
      await setOwnFact(owner, id, ON_CHAIN_ID, own);
      await setOwnFact(owner, id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered');
      await copyMetadata();
      vi.spyOn(member.agent, 'hasConfirmedMetaState').mockResolvedValue(true);
      await expect(recipientsOf(member, id)).resolves.toEqual(members);
      seeRegistration(member, id, own, PRIVATE, chain.signerAddress, 6);
      await member.agent.refreshMetaSyncedFlags([id]);
      await expect(member.agent.getContextGraphOnChainId(id)).resolves.toBe(own);
      await expect(recipientsOf(member, id)).resolves.toEqual(members);
    },
  );

  it('does not take a registration of its own wallet for the one of the owner', async () => {
    const { chain, owner, member, id } = await memberOfPayroll();
    const onChainId = await registerAs(chain, chain.signerAddress, id, PRIVATE, [owner.address]);
    seeRegistration(member, id, onChainId, PRIVATE, chain.signerAddress);
    await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address].sort());
    await expect(member.agent.getContextGraphOnChainId(id)).resolves.toBeNull();
  });

  it.each([['seen as an event', true], ['that only the chain has', false]] as const)(
    'goes by a registration of the curator %s, also when that leaves an agent out', async (_label, seen) => {
      const { chain, owner, member, id, refresh } = await memberOfPayroll();
      const onChainId = await registerAs(chain, owner.address, id, PRIVATE, [owner.address]);
      if (seen) seeRegistration(member, id, onChainId, PRIVATE, owner.address);
      await expect(recipientsOf(member, id)).resolves.toEqual([owner.address]);
      expect(refresh).toHaveBeenCalledWith(id);
      await expect(member.agent.canReadContextGraph(id, { callerAgentAddress: member.address })).resolves.toBe(false);
    },
  );

  it('asks to try again while the owner of a private registration cannot be read, and then goes by the one of the curator', async () => {
    const { chain, owner, member, other, id } = await memberOfPayroll();
    await member.agent.store.insert([{
      subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${other.address}"`, graph: contextGraphMetaUri(id),
    }]);
    await registerAs(chain, owner.address, id, PRIVATE, [owner.address, member.address]);
    const read = vi.spyOn(chain, 'readContextGraphStorageRange').mockRejectedValue(new Error('chain unavailable'));
    await expect(member.agent.resolveRegisteredContextGraphAuthority(id))
      .resolves.toMatchObject({ kind: 'unavailable', detail: expect.stringMatching(/could not be read; try again/) });
    read.mockRestore();
    await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address].sort());
  });

  it('goes by a public registration of the curator once the graph\'s own metadata names it', async () => {
    const { chain, owner, member, other, id, copyMetadata } = await memberOfPayroll();
    const onChainId = await registerAs(chain, owner.address, id, PUBLIC, []);
    seeRegistration(member, id, onChainId, PUBLIC, owner.address);
    await expect(shareSecret(member, id)).resolves.not.toContain(SECRET);
    await expect(member.agent.canReadContextGraph(id, { callerAgentAddress: other.address })).resolves.toBe(false);
    await expect(member.agent.isContextGraphPublicOnChain(id, {})).resolves.toBe(false);

    await setOwnFact(owner, id, ON_CHAIN_ID, onChainId);
    await setOwnFact(owner, id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered');
    await copyMetadata();
    await expect(member.agent.canReadContextGraph(id, { callerAgentAddress: other.address })).resolves.toBe(true);
    await expect(member.agent.isContextGraphPublicOnChain(id, {})).resolves.toBe(true);
  });

  it('answers with the policy of a public registration for a public graph', async () => {
    const { chain, member } = await memberOfPayroll();
    const onChainId = await registerAs(chain, OTHER_WALLET, 'handbook', PUBLIC, []);
    member.agent.setContextGraphSubscription('handbook', { name: 'handbook', subscribed: true, synced: true }, { persist: false });
    seeRegistration(member, 'handbook', onChainId, PUBLIC, OTHER_WALLET);
    await expect(member.agent.getContextGraphOnChainPolicy('handbook')).resolves.toMatchObject({ accessPolicy: PUBLIC });
  });

  it('goes by its own metadata, not by a number that the shared ontology names', async () => {
    const { chain, owner, member, other, id } = await memberOfPayroll();
    const onChainId = await registerAs(chain, OTHER_WALLET, id, PRIVATE, [other.address, owner.address, member.address]);
    seeRegistration(member, id, onChainId, PRIVATE, OTHER_WALLET);
    await member.agent.store.insert([
      { predicate: ON_CHAIN_ID, object: `"${onChainId}"` },
      { predicate: DKG_ONTOLOGY.DKG_CURATOR, object: `did:dkg:agent:${other.address}` },
    ].map((fact) => ({ subject: contextGraphDataUri(id), graph: contextGraphDataUri('ontology'), ...fact })));
    await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address].sort());
    await setOwnFact(member, id, ON_CHAIN_ID, onChainId);
    await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address, other.address].sort());
  });

  it('changes to the registration that the owner names, from one that only the name led to', async () => {
    const { chain, owner, member, other, id, copyMetadata } = await memberOfPayroll();
    const first = await registerAs(chain, OTHER_WALLET, id, PRIVATE, [other.address, owner.address, member.address]);
    seeRegistration(member, id, first, PRIVATE, OTHER_WALLET);
    expect(member.agent.subscribedContextGraphs.get(id)?.onChainId).toBe(first);
    const own = await registerAs(chain, chain.signerAddress, id, PRIVATE, [owner.address, member.address]);
    await setOwnFact(owner, id, ON_CHAIN_ID, own);
    await copyMetadata();
    vi.spyOn(member.agent, 'hasConfirmedMetaState').mockResolvedValue(true);
    // Not before this node has read that the registration has the graph's name.
    await member.agent.refreshMetaSyncedFlags([id]);
    expect(member.agent.subscribedContextGraphs.get(id)?.onChainId).toBe(first);
    seeRegistration(member, id, own, PRIVATE, chain.signerAddress, 6);
    await member.agent.refreshMetaSyncedFlags([id]);
    expect(member.agent.subscribedContextGraphs.get(id)?.onChainId).toBe(own);
    await expect(shareSecret(member, id)).resolves.not.toContain(SECRET);
    await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address].sort());
  });

  it.each([['public', PUBLIC], ['private', PRIVATE]] as const)(
    'sends nothing with a %s registration while its own metadata cannot be read', async (_label, policy) => {
      const { chain, owner, member, id } = await memberOfPayroll();
      const onChainId = await registerAs(chain, OTHER_WALLET, id, policy, policy === PRIVATE ? [owner.address, member.address] : []);
      seeRegistration(member, id, onChainId, policy, OTHER_WALLET);
      const failing = vi.spyOn(member.agent, 'getCgMeta').mockRejectedValue(new Error('store unavailable'));
      await expect(recipientsOf(member, id)).rejects.toThrow();
      await expect(member.agent.isContextGraphPublicOnChain(id, {})).resolves.toBe(false);
      failing.mockRestore();
      if (policy === PRIVATE) await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address].sort());
    },
  );

  it('keeps the number that its own metadata names', async () => {
    const { chain, owner, member, id, copyMetadata } = await memberOfPayroll();
    const { onChainId } = await owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address });
    await copyMetadata();
    seeRegistration(member, id, onChainId, PRIVATE, chain.signerAddress);
    const second = await registerAs(chain, OTHER_WALLET, id, PRIVATE, [owner.address]);
    seeRegistration(member, id, second, PRIVATE, OTHER_WALLET, 6);
    await member.agent.makeWayForNamedRegistration(id, second);
    expect(member.agent.subscribedContextGraphs.get(id)?.onChainId).toBe(onChainId);
  });

  it('gives an agent that only the chain lists no key and no access', async () => {
    const { chain, owner, member, other, id, refresh } = await memberOfPayroll();
    const onChainId = await registerAs(chain, OTHER_WALLET, id, PRIVATE, [other.address, owner.address, member.address]);
    for (const seen of [false, true]) {
      if (seen) seeRegistration(member, id, onChainId, PRIVATE, OTHER_WALLET);
      await expect(shareSecret(member, id)).resolves.not.toContain(SECRET);
      await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address].sort());
      const gate = await member.agent.getContextGraphAgentGateAddresses(id);
      expect([...gate!].sort()).toEqual([owner.address, member.address].sort());
    }
    expect(member.keysSentTo).toContain(owner.peerId);
    expect(member.keysSentTo).not.toContain(other.peerId);
    expect(refresh).toHaveBeenCalledWith(id);
  });

  it('uses no registration but the one that the owner names', async () => {
    const { chain, owner, member, other, id, copyMetadata } = await memberOfPayroll();
    await owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address });
    await copyMetadata();
    const onChainId = await registerAs(chain, OTHER_WALLET, id, PRIVATE, [other.address, owner.address, member.address]);
    // The member missed the event of the owner's registration.
    seeRegistration(member, id, onChainId, PRIVATE, OTHER_WALLET);
    await expect(shareSecret(member, id)).rejects.toMatchObject(UNAVAILABLE);
    expect(member.gossip).toEqual([]);
    expect(member.keysSentTo).toEqual([]);
  });

  it('uses no registration while the metadata names neither one nor any member', async () => {
    const { chain, owner, member, other, id, refresh } = await memberOfPayroll();
    for (const predicate of [DKG_ONTOLOGY.DKG_ALLOWED_AGENT, DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT]) {
      await member.agent.store.deleteByPattern({ graph: contextGraphMetaUri(id), predicate });
    }
    const onChainId = await registerAs(chain, OTHER_WALLET, id, PRIVATE, [other.address, owner.address, member.address]);
    seeRegistration(member, id, onChainId, PRIVATE, OTHER_WALLET);
    await expect(shareSecret(member, id)).rejects.toMatchObject(UNAVAILABLE);
    expect(member.gossip).toEqual([]);
    expect(member.keysSentTo).toEqual([]);
    expect(refresh).toHaveBeenCalledWith(id);
  });

  it('includes an agent that the owner added later, once the metadata names the registration', async () => {
    const { chain, owner, member, other: added, id, copyMetadata, refresh } = await memberOfPayroll();
    const { onChainId } = await owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address });
    seeRegistration(member, id, onChainId, PRIVATE, chain.signerAddress);
    await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address].sort());
    expect(refresh).not.toHaveBeenCalled();

    const participants = [owner.address, member.address, added.address];
    vi.spyOn(chain, 'getContextGraphParticipantAgents').mockResolvedValue(participants);
    // The members keep sharing meanwhile, and the owner is asked for the current metadata.
    await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address].sort());
    expect(refresh).toHaveBeenCalledWith(id);
    await copyMetadata();
    await expect(recipientsOf(member, id)).resolves.toEqual([...participants].sort());
  });
});

describe('a private graph that a node created under the address of another wallet', () => {
  /** Two members of the owner's graph that created it themselves, with the lists that they were given. */
  async function createdUnderTheOwnersAddress(registeredFirst: boolean, by: 'the owner' | 'another wallet' = 'the owner') {
    const chain = new MockChainAdapter();
    const saved = new SavedRows();
    const owner = await startNode(chain);
    const member = await startNode(chain, saved);
    const outsider = await startNode(chain);
    await shareProfiles(member, owner, outsider);
    const id = `${owner.address}/payroll`;
    await createPrivate(owner, id, member);
    const register = async () => {
      const wallet = by === 'the owner' ? owner.address : OTHER_WALLET;
      const agents = by === 'the owner' ? [owner.address, member.address] : [OTHER_WALLET, outsider.address];
      const number = await registerAs(chain, wallet, id, PRIVATE, agents);
      for (const node of [owner, member, outsider]) seeRegistration(node, id, number, PRIVATE, wallet);
      return number;
    };
    const first = registeredFirst ? await register() : undefined;
    await createPrivate(member, id, owner);
    await createPrivate(outsider, id);
    for (const node of [member, outsider]) {
      const created = node.agent.subscribedContextGraphs.get(id);
      node.agent.setContextGraphSubscription(id, { ...created, name: id, subscribed: true, synced: true, metaSynced: true }, {});
      vi.spyOn(node.agent, 'refreshMetaFromCurator').mockResolvedValue(false);
    }
    return { chain, saved, owner, member, outsider, id, onChainId: first ?? await register() };
  }

  describe.each([['before', false], ['after', true]] as const)('%s its owner registered it', (_label, registeredFirst) => {
    const start = () => createdUnderTheOwnersAddress(registeredFirst);

    it('uses that registration', async () => {
      const { owner, member, id, onChainId } = await start();
      await expect(member.agent.getContextGraphOnChainId(id)).resolves.toBe(onChainId);
      await expect(member.agent.resolveRegisteredContextGraphAuthority(id)).resolves.toMatchObject({ kind: 'private', onChainId: BigInt(onChainId) });
      await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address].sort());
      await expect(member.agent.canReadContextGraph(id, { callerAgentAddress: member.address })).resolves.toBe(true);
    });

    it('refuses an agent that the registration leaves out, whatever its own list says', async () => {
      const { outsider, id } = await start();
      await expect(outsider.agent.canReadContextGraph(id, { callerAgentAddress: outsider.address })).resolves.toBe(false);
    });

    it('goes on when the metadata of the owner has come in beside its own', async () => {
      const { owner, member, id, onChainId } = await start();
      const [subject, graph] = [contextGraphDataUri(id), contextGraphMetaUri(id)];
      await member.agent.store.insert([
        { subject, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: `did:dkg:agent:${owner.address}`, graph },
        { subject, predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: '"registered"', graph },
      ]);
      await expect(member.agent.resolveRegisteredContextGraphAuthority(id)).resolves.toMatchObject({ kind: 'private', onChainId: BigInt(onChainId) });
      await expect(shareSecret(member, id)).resolves.not.toContain(SECRET);
    });
  });

  it('keeps its own copy private beside a public registration, until the metadata of the owner names that one', async () => {
    const chain = new MockChainAdapter();
    const [owner, member] = [await startNode(chain), await startNode(chain)];
    const id = `${owner.address}/handbook`;
    await createPrivate(member, id, owner);
    const onChainId = await registerAs(chain, owner.address, id, PUBLIC, []);
    seeRegistration(member, id, onChainId, PUBLIC, owner.address);
    await expect(member.agent.canReadContextGraph(id, { callerAgentAddress: OTHER_WALLET })).resolves.toBe(false);
    await expect(member.agent.isContextGraphPublicOnChain(id, {})).resolves.toBe(false);
    await member.agent.store.insert([{ subject: contextGraphDataUri(id), predicate: ON_CHAIN_ID, object: `"${onChainId}"`, graph: contextGraphMetaUri(id) }]);
    await expect(member.agent.resolveRegisteredContextGraphAuthority(id)).resolves.toMatchObject({ kind: 'public', onChainId: BigInt(onChainId) });
  });

  it('uses a registration of another wallet once the metadata of the owner names it', async () => {
    const { owner, member, id, onChainId } = await createdUnderTheOwnersAddress(true, 'another wallet');
    const [subject, graph] = [contextGraphDataUri(id), contextGraphMetaUri(id)];
    await member.agent.store.insert([
      { subject, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: `did:dkg:agent:${owner.address}`, graph },
      { subject, predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: '"registered"', graph },
      { subject, predicate: ON_CHAIN_ID, object: `"${onChainId}"`, graph },
    ]);
    await expect(member.agent.resolveRegisteredContextGraphAuthority(id)).resolves.toMatchObject({ kind: 'private', onChainId: BigInt(onChainId) });
  });

  it('uses the registration of the owner after a restart too', async () => {
    const { chain, saved, owner, member, id, onChainId } = await createdUnderTheOwnersAddress(false);
    expect(member.agent.subscribedContextGraphs.get(id)?.onChainId).toBe(onChainId);
    const restarted = await restart(member, chain, saved);
    await restarted.agent.rehydrateContextGraphsFromDurableState();
    await expect(restarted.agent.resolveRegisteredContextGraphAuthority(id)).resolves.toMatchObject({
      kind: 'private', onChainId: BigInt(onChainId), participantAgents: expect.arrayContaining([owner.address, member.address]),
    });
  });

  it.each([['before', true], ['after', false]] as const)(
    'does not use a registration of a third wallet, made %s it was created', async (_label, registeredFirst) => {
      const { owner, member, outsider, id } = await createdUnderTheOwnersAddress(registeredFirst, 'another wallet');
      await expect(member.agent.getContextGraphOnChainId(id)).resolves.toBeNull();
      await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address].sort());
      await expect(member.agent.canReadContextGraph(id, { callerAgentAddress: outsider.address })).resolves.toBe(false);
      await expect(shareSecret(member, id)).resolves.not.toContain(SECRET);
    },
  );
});

describe('which registration a private graph has', () => {
  const root = (id: string, predicate: string, value: string) => ({
    subject: contextGraphDataUri(id), predicate, object: `"${value}"`, graph: contextGraphMetaUri(id),
  });
  /** The number that the graph's own metadata names on a node. */
  const namedOn = async (node: TestNode, id: string): Promise<string | undefined> => {
    const rows = await node.agent.store.query(
      `SELECT ?n WHERE { GRAPH <${contextGraphMetaUri(id)}> { <${contextGraphDataUri(id)}> <${ON_CHAIN_ID}> ?n } }`);
    const numbers = (rows.type === 'bindings' ? rows.bindings : []).map((row) => /^"([^"]*)"/u.exec(row['n']!)![1]!);
    return numbers.length > 1 ? numbers.sort().join(' and ') : numbers[0];
  };
  const takePage = (node: TestNode, from: TestNode, rows: object[]) => (node.agent as unknown as {
    insertSyncedQuadsAndInvalidateListCache(quads: object[], options: { fromPeerId: string }): Promise<void>;
  }).insertSyncedQuadsAndInvalidateListCache(rows, { fromPeerId: from.peerId });

  async function memberOfLedger() {
    const chain = new MockChainAdapter();
    const [owner, member, other] = [await startNode(chain), await startNode(chain), await startNode(chain)];
    await shareProfiles(member, owner, other);
    const id = `${owner.address}/ledger`;
    await createPrivate(owner, id, member);
    const rows = await owner.agent.store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${contextGraphMetaUri(id)}> { ?s ?p ?o } }`);
    if (rows.type !== 'bindings') throw new Error('expected rows');
    await member.agent.store.insert(rows.bindings.map((row) => ({
      subject: row['s']!, predicate: row['p']!, object: row['o']!, graph: contextGraphMetaUri(id),
    })));
    member.agent.setContextGraphSubscription(id, { name: id, subscribed: true, synced: true, metaSynced: true }, { persist: false });
    const refresh = vi.spyOn(member.agent, 'refreshMetaFromCurator').mockResolvedValue(false);
    // The owner's wallet has signed a request on its own peer.
    signedPeerWalletsOf(member.agent).note(id, owner.peerId, owner.address);
    return { chain, owner, member, other, id, refresh };
  }

  it.each([['private', PRIVATE], ['public', PUBLIC]] as const)(
    'is not said by a page from another node than the curator\'s, with a %s registration', async (_label, policy) => {
      const { chain, owner, member, other, id, refresh } = await memberOfLedger();
      const agents = policy === PRIVATE ? [owner.address, member.address, other.address] : [];
      const number = await registerAs(chain, OTHER_WALLET, id, policy, agents);
      await takePage(member, other, [root(id, ON_CHAIN_ID, number), root(id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered')]);
      expect(await namedOn(member, id)).toBeUndefined();
      await expect(member.agent.readLocalContextGraphRegistrationStatus(id)).resolves.toBe('unregistered');
      expect(refresh).toHaveBeenCalledWith(id);
      await expect(shareSecret(member, id)).resolves.not.toContain(SECRET);
      expect(member.keysSentTo).not.toContain(other.peerId);
      await expect(member.agent.canReadContextGraph(id, { callerAgentAddress: other.address })).resolves.toBe(false);
      await expect(answersSync(member, other, id)).resolves.toBe(false);
    },
  );

  it.each([
    ['a member', 'private', PRIVATE], ['a member', 'public', PUBLIC], ['the owner', 'private', PRIVATE], ['the owner', 'public', PUBLIC],
  ] as const)('is not said by the shared ontology graph: on the node of %s, with a %s registration', async (who, _label, policy) => {
    const { chain, owner, member, other, id } = await memberOfLedger();
    await shareProfiles(owner, member, other);
    const node = who === 'a member' ? member : owner;
    const agents = policy === PRIVATE ? [owner.address, member.address, other.address] : [];
    const number = await registerAs(chain, OTHER_WALLET, id, policy, agents);
    const ontology = contextGraphDataUri('ontology');
    await takePage(node, other, [
      { ...root(id, ON_CHAIN_ID, number), graph: ontology },
      { ...root(id, `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`, ethers.id(id)), graph: ontology },
    ]);
    // As at every start, and before each discovery in the store.
    const moved = await (node.agent as unknown as {
      relocatePrivateContextGraphMetadata(): Promise<{ movedToMeta: readonly string[] }>;
    }).relocatePrivateContextGraphMetadata();
    expect(moved.movedToMeta).toEqual([id]);
    expect(await namedOn(node, id)).toBeUndefined();
    await expect(shareSecret(node, id)).resolves.not.toContain(SECRET);
    expect(node.keysSentTo).not.toContain(other.peerId);
    await expect(node.agent.canReadContextGraph(id, { callerAgentAddress: other.address })).resolves.toBe(false);
    const listed = who === 'a member' ? owner : member;
    await expect(node.agent.canReadContextGraph(id, { callerAgentAddress: listed.address })).resolves.toBe(true);
  });

  it('is said by a page from the curator\'s node', async () => {
    const { chain, owner, member, id } = await memberOfLedger();
    const number = await registerAs(chain, OTHER_WALLET, id, PRIVATE, [owner.address, member.address]);
    await takePage(member, owner, [root(id, ON_CHAIN_ID, number), root(id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered')]);
    expect(await namedOn(member, id)).toBe(number);
    await expect(member.agent.readLocalContextGraphRegistrationStatus(id)).resolves.toBe('registered');
    await expect(member.agent.resolveRegisteredContextGraphAuthority(id)).resolves.toMatchObject({ kind: 'private', onChainId: BigInt(number) });
  });

  it.each([
    ['names another one', '9', 'registered', '9', false],
    ['says that there is none', undefined, 'unregistered', undefined, false],
    ['ends before the number', undefined, 'registered', '7', true],
  ] as const)('is said by the curator\'s page over an earlier number, when it %s', async (_label, states, status, left, asks) => {
    const { owner, member, id, refresh } = await memberOfLedger();
    await member.agent.store.insert([root(id, ON_CHAIN_ID, '7'), root(id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered')]);
    refresh.mockClear();
    await takePage(member, owner, [
      root(id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, status), ...(states === undefined ? [] : [root(id, ON_CHAIN_ID, states)]),
    ]);
    expect(await namedOn(member, id)).toBe(left);
    const held = await member.agent.store.query(`SELECT ?n WHERE { GRAPH <${contextGraphMetaUri(id)}> { ?s <${ON_CHAIN_ID}> ?n } }`);
    expect(held.type === 'bindings' ? held.bindings : []).toHaveLength(left === undefined ? 0 : 1);
    await expect(member.agent.readLocalContextGraphRegistrationStatus(id)).resolves.toBe(status);
    expect(refresh.mock.calls.length > 0).toBe(asks);
  });

  it.each([['private', PRIVATE], ['public', PUBLIC]] as const)(
    'no longer is a bound %s one that the curator\'s page does not name', async (_label, policy) => {
      const { chain, owner, member, other, id } = await memberOfLedger();
      const agents = policy === PRIVATE ? [owner.address, member.address, other.address] : [];
      const number = await registerAs(chain, OTHER_WALLET, id, policy, agents);
      await member.agent.store.insert([root(id, ON_CHAIN_ID, number), root(id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered')]);
      seeRegistration(member, id, number, policy, OTHER_WALLET);
      expect(await namedOn(member, id)).toBe(number);
      await takePage(member, owner, [root(id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'unregistered')]);
      expect(await namedOn(member, id)).toBeUndefined();
      await expect(shareSecret(member, id)).resolves.not.toContain(SECRET);
      expect(member.keysSentTo).not.toContain(other.peerId);
      await expect(member.agent.canReadContextGraph(id, { callerAgentAddress: other.address })).resolves.toBe(false);
      await expect(member.agent.canReadContextGraph(id, { callerAgentAddress: owner.address })).resolves.toBe(true);
    },
  );

  it('is said by the curator\'s page also where an earlier page called the graph public', async () => {
    const { owner, member, other } = await memberOfLedger();
    const id = `${owner.address}/journal`;
    signedPeerWalletsOf(member.agent).note(id, owner.peerId, owner.address);
    const type = { subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: contextGraphMetaUri(id) };
    const curator = { ...type, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: `did:dkg:agent:${owner.address}` };
    await takePage(member, other, [type, curator, root(id, DKG_ONTOLOGY.DKG_ACCESS_POLICY, 'public'), root(id, ON_CHAIN_ID, '7')]);
    expect(await namedOn(member, id)).toBe('7');
    await takePage(member, owner, [
      type, curator, root(id, DKG_ONTOLOGY.DKG_ACCESS_POLICY, 'private'), root(id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'unregistered'),
    ]);
    expect(await namedOn(member, id)).toBeUndefined();
  });

  it('is asked of the curator when its page says private after a number from a public one', async () => {
    const { owner, member, other, refresh } = await memberOfLedger();
    const id = `${owner.address}/journal`;
    signedPeerWalletsOf(member.agent).note(id, owner.peerId, owner.address);
    const type = { ...root(id, DKG_ONTOLOGY.RDF_TYPE, ''), object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH };
    const curator = { ...type, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: `did:dkg:agent:${owner.address}` };
    await takePage(member, other, [type, curator, root(id, DKG_ONTOLOGY.DKG_ACCESS_POLICY, 'public'), root(id, ON_CHAIN_ID, '7')]);
    // The curator's answer in two parts.
    await takePage(member, owner, [root(id, ON_CHAIN_ID, '9'), root(id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered')]);
    refresh.mockClear();
    await takePage(member, owner, [type, curator, root(id, DKG_ONTOLOGY.DKG_ACCESS_POLICY, 'private')]);
    expect(refresh).toHaveBeenCalledWith(id);
  });

  it('is the one of the owner\'s wallet where the owner\'s metadata says registered without a number', async () => {
    const { chain, owner, member, id } = await memberOfLedger();
    const number = await registerAs(chain, owner.address, id, PRIVATE, [owner.address, member.address]);
    seeRegistration(member, id, number, PRIVATE, owner.address);
    await takePage(member, owner, [root(id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered')]);
    expect(await namedOn(member, id)).toBeUndefined();
    await expect(member.agent.getContextGraphOnChainId(id)).resolves.toBe(number);
    await expect(member.agent.resolveRegisteredContextGraphAuthority(id)).resolves.toMatchObject({ kind: 'private', onChainId: BigInt(number) });
    await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address].sort());
  });

  it('is not known from a wallet while the metadata names two curators', async () => {
    const { member, id } = await memberOfLedger();
    const isAnothers = () => (member.agent as unknown as {
      isAnothersRegistration(id: string, onChainId: bigint, owner: string): Promise<boolean>;
    }).isAnothersRegistration(id, 7n, OTHER_WALLET);
    await expect(isAnothers()).resolves.toBe(true);
    await member.agent.store.insert([{ ...root(id, DKG_ONTOLOGY.DKG_CURATOR, ''), object: `did:dkg:agent:${member.address}` }]);
    await expect(isAnothers()).resolves.toBe(true);
  });

  it('is written into the metadata when registering finds the number bound already', async () => {
    const chain = new MockChainAdapter();
    const owner = await startNode(chain);
    const id = `${owner.address}/ledger`;
    await createPrivate(owner, id);
    const number = await registerAs(chain, owner.address, id, PRIVATE, [owner.address]);
    seeRegistration(owner, id, number, PRIVATE, owner.address);
    expect(owner.agent.subscribedContextGraphs.get(id)?.onChainId).toBe(number);
    expect(await namedOn(owner, id)).toBeUndefined();
    await expect(owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address }))
      .resolves.toMatchObject({ onChainId: number, alreadyOnChain: true });
    expect(await namedOn(owner, id)).toBe(number);
  });

  it.each([['has signed on a peer', true], ['is not known on any peer', false]] as const)(
    'is asked of the owner by a node that created the graph itself, once the owner\'s wallet %s', async (_label, known) => {
      const chain = new MockChainAdapter();
      const [owner, member] = [await startNode(chain), await startNode(chain)];
      const id = `${owner.address}/ledger`;
      await createPrivate(member, id, owner);
      const refresh = vi.spyOn(member.agent, 'refreshMetaFromCurator').mockResolvedValue(false);
      if (known) signedPeerWalletsOf(member.agent).note(id, owner.peerId, owner.address);
      const number = await registerAs(chain, OTHER_WALLET, id, PRIVATE, [owner.address, member.address]);
      await member.agent.resolveRegisteredContextGraphAuthority(id);
      expect(refresh).not.toHaveBeenCalled();
      seeRegistration(member, id, number, PRIVATE, OTHER_WALLET);
      await expect(member.agent.resolveRegisteredContextGraphAuthority(id)).resolves.toMatchObject({ kind: 'unregistered' });
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      expect(refresh.mock.calls).toEqual(known ? [[id, { trustedCuratorPeerId: owner.peerId, expectedCuratorAddress: owner.address }]] : []);
      // Once per pause, however often it is asked.
      await member.agent.resolveRegisteredContextGraphAuthority(id);
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      expect(refresh).toHaveBeenCalledTimes(known ? 1 : 0);
    },
  );

  it('is taken from the owner\'s metadata by a node that created the graph itself', async () => {
    const chain = new MockChainAdapter();
    const [owner, member] = [await startNode(chain), await startNode(chain)];
    const id = `${owner.address}/ledger`;
    await shareProfiles(member, owner);
    await createPrivate(owner, id, member);
    await createPrivate(member, id, owner);
    const number = await registerAs(chain, OTHER_WALLET, id, PRIVATE, [owner.address, member.address]);
    const rows = await owner.agent.store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${contextGraphMetaUri(id)}> { ?s ?p ?o } }`);
    if (rows.type !== 'bindings') throw new Error('expected rows');
    const quads = [...rows.bindings.map((row) => ({
      subject: row['s']!, predicate: row['p']!, object: row['o']!, graph: contextGraphMetaUri(id),
    })).filter((quad) => quad.predicate !== DKG_ONTOLOGY.DKG_REGISTRATION_STATUS),
    root(id, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered'), root(id, ON_CHAIN_ID, number)];
    const fetchSyncPages = vi.fn(async (..._args: unknown[]) => ({ quads, checkpointKey: 'owner', resumedFromOffset: 0, completed: true }));
    Object.assign(member.agent, { fetchSyncPages });
    Object.assign((member.agent as unknown as { node: { libp2p: object } }).node.libp2p, {
      getConnections: () => [{ remotePeer: { toString: () => owner.peerId } }],
    });
    signedPeerWalletsOf(member.agent).note(id, owner.peerId, owner.address);
    seeRegistration(member, id, number, PRIVATE, OTHER_WALLET);
    await expect(member.agent.resolveRegisteredContextGraphAuthority(id)).resolves.toMatchObject({ kind: 'unregistered' });
    await vi.waitFor(async () => { expect(await namedOn(member, id)).toBe(number); });
    expect(fetchSyncPages.mock.calls[0]![1]).toBe(owner.peerId);
    await vi.waitFor(async () => {
      await expect(member.agent.resolveRegisteredContextGraphAuthority(id)).resolves.toMatchObject({ kind: 'private', onChainId: BigInt(number) });
    });
    await expect(recipientsOf(member, id)).resolves.toEqual([owner.address, member.address].sort());
  });
});

describe('the payload of a permanent publish', () => {
  /** `undefined` stands for plaintext. */
  const publishKey = (node: TestNode, id: string) => (
    node.agent._resolveCuratedChainKeyContext(id, undefined, node.address, undefined, 'publish')
  );

  it('is encrypted for a private graph with its own registration, and refused with only a public one', async () => {
    const chain = new MockChainAdapter();
    const owner = await startNode(chain);
    const [own, other] = ['own', 'other'].map((name) => `${owner.address}/${name}`) as [string, string];
    await createPrivate(owner, own);
    await owner.agent.registerContextGraph(own, { callerAgentAddress: owner.address });
    await expect(publishKey(owner, own)).resolves.toMatchObject({ senderAddress: owner.address });
    await createPrivate(owner, other);
    const onChainId = await registerAs(chain, OTHER_WALLET, other, PUBLIC, []);
    await setOwnFact(owner, other, ON_CHAIN_ID, onChainId);
    await setOwnFact(owner, other, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, 'registered');
    seeRegistration(owner, other, onChainId, PUBLIC, OTHER_WALLET);
    await expect(publishKey(owner, other)).rejects.toMatchObject(UNAVAILABLE);
  });

  it('is plaintext for a public graph that is not registered, only when its policy can be read', async () => {
    const owner = await startNode(new MockChainAdapter());
    const id = `${owner.address}/handbook`;
    await owner.agent.createContextGraph({ id, name: id, callerAgentAddress: owner.address });
    await expect(publishKey(owner, id)).resolves.toBeUndefined();
    vi.spyOn(owner.agent, 'isPrivateContextGraph').mockRejectedValue(new Error('store unavailable'));
    await expect(publishKey(owner, id)).rejects.toThrow(/access-policy is unknown/);
  });
});

describe('agentsConfirmedByMetadata', () => {
  const [A, B, C] = ['0xaA', '0xbB', '0xcC'].map((prefix) => prefix.padEnd(42, '1')) as [string, string, string];
  const facts = (own: object = {}, lists: object = {}) => ({
    ownRegistration: { curators: [], ...own }, allowedAgents: [A], participantAgents: [], revokedAgents: [], ...lists,
  });

  it.each([
    ['all agents of the registration that the metadata names', facts({ onChainId: '7' }), [A, B]],
    ['no agent of another registration', facts({ onChainId: '8' }), null],
    ['only agents that both list while the metadata names none', facts(), [A]],
    ['listed participants and the curator too', facts({ curators: [`did:dkg:agent:${C}`] }, { participantAgents: [B.toLowerCase()] }), [A, B]],
    ['no agent that the metadata revoked', facts({}, { allowedAgents: [A, B], revokedAgents: [B.toUpperCase().replace('0X', '0x')] }), [A]],
    ['all agents of the named registration, also without a list', facts({ onChainId: '7' }, { allowedAgents: [] }), [A, B]],
    ['no agent while the metadata has neither a number nor a list', facts({ curators: [`did:dkg:agent:${A}`] }, { allowedAgents: [] }), null],
    ['only listed agents when the named number cannot be read', facts({ onChainId: 'seven' }), [A]],
  ])('gives %s', (_label, input, expected) => {
    expect(agentsConfirmedByMetadata(input, 7n, [A, B])).toEqual(expected);
  });

  it('gives only listed agents of a named registration that is not the owner\'s', () => {
    expect(agentsConfirmedByMetadata(facts({ onChainId: '7' }), 7n, [A, B], true)).toEqual([A]);
  });
});

describe('a graph whose numbers are withheld', () => {
  it('takes no number by its name until it is released', () => {
    const bindings = new ContextGraphBindingState();
    const subscription = {};
    const nameHash = ethers.id('payroll');
    bindings.withhold('payroll', []);
    expect(bindings.bindReverseCandidate('payroll', subscription, '7', nameHash))
      .toEqual({ previous: undefined, current: undefined, changed: false, onChainIdChanged: false });
    expect(subscription).toEqual({});
    bindings.release('payroll');
    expect(bindings.bindReverseCandidate('payroll', subscription, '7', nameHash)).toMatchObject({ changed: true, current: { onChainId: '7' } });
  });
});

describe('readOpenPrivateRegistrations', () => {
  const rows = (id: string, facts: Array<[string, string]>) => facts.map(([predicate, value]) => ({
    subject: contextGraphDataUri(id), predicate, object: `"${value}"`, graph: contextGraphMetaUri(id),
  }));
  const [POLICY, STATUS] = [DKG_ONTOLOGY.DKG_ACCESS_POLICY, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS];

  it('gives the private graphs that are not registered, with their curators, and names every graph that it reads', async () => {
    const store = new OxigraphStore();
    const ids = Array.from({ length: 40 }, (_, i) => `graph-${i}`);
    await store.insert(ids.flatMap((id) => rows(id, [[POLICY, 'private'], [STATUS, 'unregistered'], [DKG_ONTOLOGY.DKG_CURATOR, `did:dkg:agent:${id}`]])));
    await store.insert([
      ...rows('no-curator', [[POLICY, 'private'], [STATUS, 'unregistered']]),
      ...rows('sent', [[POLICY, 'private'], [STATUS, 'unregistered'], [STATUS, 'pending']]),
      ...rows('registered', [[POLICY, 'private'], [STATUS, 'registered']]),
      ...rows('public', [[POLICY, 'public'], [STATUS, 'unregistered']]),
    ]);
    const query = vi.spyOn(store, 'query');
    const open = await readOpenPrivateRegistrations(store, [...ids, 'no-curator', 'sent', 'registered', 'public', 'unknown']);
    expect([...open.keys()].sort()).toEqual([...ids, 'no-curator', 'sent'].sort());
    expect(open.get('graph-39')).toEqual({ status: 'unregistered', curators: ['did:dkg:agent:graph-39'] });
    expect(open.get('no-curator')).toEqual({ status: 'unregistered', curators: [] });
    expect(open.get('sent')).toMatchObject({ status: 'pending' });
    expect(query).toHaveBeenCalledTimes(2);
    for (const [sparql] of query.mock.calls) expect(sparql).not.toMatch(/GRAPH\s+\?/u);
  });
});

describe('the registration of a private graph', () => {
  const [CURATOR, WALLET] = ['0xaA', '0xbB'].map((prefix) => prefix.padEnd(42, '1')) as [string, string];

  it('may belong to its one curator or to the wallet that registers for it', () => {
    expect(ownersOfOpenRegistration([`did:dkg:agent:${CURATOR}`], WALLET)).toEqual([CURATOR, WALLET]);
    expect(ownersOfOpenRegistration([`did:dkg:agent:${CURATOR}`], undefined)).toEqual([CURATOR]);
    expect(ownersOfOpenRegistration([CURATOR, WALLET], WALLET)).toEqual([]);
    expect(ownersOfOpenRegistration(['did:dkg:agent:12D3KooWPeer'], WALLET)).toEqual([]);
  });

  it.each([
    ['its owner\'s private one', {}, true],
    ['one whose state is not known yet', { active: null }, true],
    ['a public one', { accessPolicy: PUBLIC }, false],
    ['a retired one', { active: false }, false],
    ['one of another wallet', { owner: OTHER_WALLET }, false],
    ['one without a known owner', { owner: null }, false],
  ])('is %s: %s %s', (_label, over, expected) => {
    const facts = { owner: CURATOR.toLowerCase(), accessPolicy: PRIVATE, active: true, ...over };
    expect(isOwnersPrivateRegistration(facts, [CURATOR, WALLET])).toBe(expected);
  });

  it('is named by the graph\'s own metadata, once', () => {
    const fact = (object: string, id = 'payroll') => ({
      subject: contextGraphDataUri(id), predicate: ON_CHAIN_ID, object, graph: contextGraphMetaUri(id),
    });
    expect(namedRegistration('payroll', [fact('"7"'), fact('"9"', 'other')])).toBe('7');
    expect(namedRegistration('payroll', [fact('"7"'), fact('"8"')])).toBeUndefined();
    expect(namedRegistration('payroll', [])).toBeUndefined();
  });
});
