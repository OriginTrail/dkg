// SPDX-License-Identifier: Apache-2.0
/**
 * Real agents over libp2p on 127.0.0.1 and one in-memory chain, for a member
 * that a curator added by wallet address (#2862). Each file that uses them
 * calls `stopNodesAfterEach`.
 */
import { afterEach, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGEvent, PROTOCOL_JOIN_REQUEST } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { DKGAgent, type ContextGraphSubscriptionRecord } from '../../src/index.js';
import type { ContextGraphMembershipRecord } from '../../src/dkg-agent-types.js';
import { PROTOCOL_CURATOR_NODE_PROOF } from '../../src/curator-node-proof.js';
import { automaticJoinRequest, LISTED_MEMBER_JOIN_DECISION_WAIT_MS, type AutomaticJoinRequest } from '../../src/requester-join-policy.js';
import { REQUESTER_JOIN_STATE_GRAPH } from '../../src/requester-join-state-record.js';
import { makeTestKaNumberAllocator } from './ka-allocator.js';

const NAME = 'http://schema.org/name';
const agents: DKGAgent[] = [];
const dirs: string[] = [];

/** Stops the nodes that were started so far, and removes their folders. */
export async function stopNodes(): Promise<void> {
  vi.restoreAllMocks();
  await Promise.allSettled(agents.splice(0).map((agent) => agent.stop()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

/** Call once in a test file: it stops the nodes that a test started, and removes their folders. */
export function stopNodesAfterEach(): void {
  afterEach(stopNodes, 60_000);
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function eventually<T>(read: () => Promise<T> | T, accept: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!accept(value) && Date.now() < deadline) {
    await sleep(200);
    value = await read();
  }
  return value;
}

/** One chain, seen by each node through an adapter that signs with that node's own wallet. */
export function sharedChain() {
  const first = new MockChainAdapter('mock:31337', ethers.Wallet.createRandom().address);
  return {
    first,
    viewOf(signer: string): MockChainAdapter {
      const view = new MockChainAdapter('mock:31337', signer);
      Object.assign(view, { contextGraphs: Reflect.get(first, 'contextGraphs') });
      // One number for each registration, whichever node makes it.
      return Object.defineProperty(view, 'nextContextGraphId', {
        get: () => Reflect.get(first, 'nextContextGraphId'),
        set: (next: bigint) => { Reflect.set(first, 'nextContextGraphId', next); },
      });
    },
  };
}

/** What a node keeps of its subscriptions and memberships across a restart. */
export function savedRows() {
  return {
    subscriptions: new Map<string, ContextGraphSubscriptionRecord>(),
    memberships: new Map<string, ContextGraphMembershipRecord & { updatedAt: number }>(),
  };
}

interface NodeOptions {
  readonly wallet?: ethers.HDNodeWallet;
  readonly signer?: string;
  readonly dataDir?: string;
  readonly nodeRole?: 'core' | 'edge';
  readonly subscriptions?: Map<string, ContextGraphSubscriptionRecord>;
  readonly memberships?: ReturnType<typeof savedRows>['memberships'];
  readonly beforeStart?: (agent: DKGAgent) => void;
  /** Off: the node follows the publish topics of its graphs. */
  readonly catalog?: boolean;
}

export async function startNode(name: string, chain: ReturnType<typeof sharedChain>, options: NodeOptions = {}) {
  const wallet = options.wallet ?? ethers.Wallet.createRandom();
  const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), 'dkg-listed-member-'));
  if (options.dataDir === undefined) dirs.push(dataDir);
  const { subscriptions, memberships } = options;
  const memberKey = (graph: string, type: string, id: string) => `${graph}|${type}|${id}`;
  const agent = await DKGAgent.create({
    name,
    chainAdapter: chain.viewOf(options.signer ?? wallet.address),
    bootstrapPeers: [],
    listenHost: '127.0.0.1',
    listenPort: 0,
    skills: [],
    dataDir,
    ...(options.nodeRole === undefined ? {} : { nodeRole: options.nodeRole }),
    kaNumberAllocator: makeTestKaNumberAllocator(),
    ...(options.catalog === undefined ? {} : { rfc64CatalogActivation: { enabled: options.catalog } }),
    chainConfig: { rpcUrl: 'http://127.0.0.1:0', hubAddress: ethers.ZeroAddress, operationalKeys: [wallet.privateKey] },
    ...(subscriptions === undefined ? {} : {
      contextGraphSubscriptionStore: {
        loadAll: async () => [...subscriptions.values()],
        save: async (record) => { subscriptions.set(record.id, { ...record }); },
        delete: async (id) => { subscriptions.delete(id); },
      },
    }),
    ...(memberships === undefined ? {} : {
      contextGraphMembershipStore: {
        loadAll: async () => [...memberships.values()],
        upsert: async (row) => {
          memberships.set(memberKey(row.contextGraphId, row.principalType, row.principalId), { ...row });
        },
        delete: async (graph, type, id) => { memberships.delete(memberKey(graph, type, id)); },
      },
    }),
  });
  agents.push(agent);
  options.beforeStart?.(agent);
  await agent.start();
  return { agent, wallet, dataDir, address: agent.getDefaultAgentAddress()! };
}

/** The member's node after an orderly stop, with what it kept in `saved`. */
export async function restartNode(
  node: Pick<Awaited<ReturnType<typeof startNode>>, 'agent' | 'wallet' | 'dataDir'>, chain: ReturnType<typeof sharedChain>, saved: ReturnType<typeof savedRows>,
) {
  await node.agent.stop();
  return startNode('Member', chain, { wallet: node.wallet, dataDir: node.dataDir, ...saved });
}

export async function connect(from: DKGAgent, to: DKGAgent): Promise<void> {
  await from.connectTo(to.multiaddrs.find((address) => address.includes('/tcp/') && !address.includes('/p2p-circuit'))!);
  const known = await eventually(
    () => from.node.libp2p.peerStore.get(to.node.libp2p.peerId).then((peer) => peer.protocols.length, () => 0),
    (count) => count > 0,
  );
  expect(known, 'identify has completed').toBeGreaterThan(0);
}

/** The curator's private graph; `members` are listed on chain at its registration. */
export async function privateGraph(curator: DKGAgent, owner: string, members: Record<string, string[]>) {
  const contextGraphId = `${owner.toLowerCase()}/listed-members`;
  await curator.createContextGraph({
    id: contextGraphId, name: 'Listed members', accessPolicy: 1, callerAgentAddress: owner, ...members,
  });
  const { onChainId } = await curator.registerContextGraph(contextGraphId, { callerAgentAddress: owner });
  return { contextGraphId, onChainId: String(onChainId) };
}

export async function share(curator: DKGAgent, contextGraphId: string, name: string): Promise<void> {
  if (!await curator.assertion.history(contextGraphId, name).catch(() => null)) {
    await curator.assertion.create(contextGraphId, name);
    await curator.assertion.write(contextGraphId, name, [
      { subject: `urn:test:${name}`, predicate: NAME, object: `"${name}"` },
    ]);
  }
  await curator.assertion.promote(contextGraphId, name);
}

/** The values that the member reads of what `share` shared as `name`; it waits until they are exactly that one. */
export async function received(member: DKGAgent, contextGraphId: string, name: string, timeoutMs?: number): Promise<string[]> {
  return eventually(
    () => member.query(
      `SELECT ?name WHERE { <urn:test:${name}> <${NAME}> ?name }`, { contextGraphId, includeSharedMemory: true },
    ).then(({ bindings }) => bindings.map((row) => row['name'] ?? ''), () => []),
    (values) => values.length === 1 && values[0] === `"${name}"`,
    timeoutMs,
  );
}

/** The curator holds the member's encryption key already, as it does once it has the member's profile. */
export async function shareKeyWith(curator: DKGAgent, member: DKGAgent, address: string): Promise<void> {
  await curator.cacheVerifiedJoinEncryptionKeys(await member.signJoinRequest('elsewhere', address), member.peerId);
}

/** A request gets a minute before the next one goes out. */
export function aMinuteLater(): void {
  const now = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => now() + LISTED_MEMBER_JOIN_DECISION_WAIT_MS);
}

/** What the first call of a spied method resolved with; one that failed fails the test. */
export async function answerOf(
  spy: { mock: { settledResults: ReadonlyArray<{ type: string; value: unknown }> } },
): Promise<unknown> {
  const first = await eventually(() => spy.mock.settledResults[0], (result) => (result?.type ?? 'incomplete') !== 'incomplete');
  expect(first).toMatchObject({ type: 'fulfilled' });
  return first!.value;
}

/** What the node logs of the graph from now on, for its user or for whoever looks into it. */
export function logOf(agent: DKGAgent, contextGraphId: string): () => string[] {
  const log = Reflect.get(agent, 'log') as Record<'info' | 'debug', (...args: unknown[]) => void>;
  const spies = (['info', 'debug'] as const).map((level) => vi.spyOn(log, level));
  return () => spies.flatMap((spy) => spy.mock.calls.map(([, message]) => String(message)))
    .filter((message) => message.includes(`"${contextGraphId}"`));
}

/** Subscribe, and wait until the member's node found this listing, and said what it did about it. */
export async function subscribeAndLook(
  member: DKGAgent, contextGraphId: string, onChainId: string, listing: object, outcome: string,
): Promise<void> {
  const look = vi.spyOn(member, 'resolveMemberListing');
  const logged = logOf(member, contextGraphId);
  member.subscribeToContextGraph(contextGraphId, { onChainId });
  expect(await answerOf(look)).toMatchObject(listing);
  const said = await eventually(logged, (messages) => messages.some((message) => message.includes(outcome)), 40_000);
  expect(said).toContainEqual(expect.stringContaining(outcome));
}

type Messenger = {
  sendReliable(peerId: string, protocol: string, payload: Uint8Array, options?: object): Promise<unknown>;
  processOutboxTick(now: number): Promise<void>;
};
export const messengerOf = (agent: DKGAgent) => Reflect.get(agent, 'messenger') as Messenger;
export const decoded = (bytes: unknown) => JSON.parse(new TextDecoder().decode(bytes as Uint8Array));
export const encoded = (body: object) => new TextEncoder().encode(JSON.stringify(body));

/** From now on the node reads the answers to its join requests as an earlier version does, which knows nothing of `rejectedGeneration`. */
export function withoutRejectedGeneration(agent: DKGAgent): void {
  const messenger = messengerOf(agent);
  const send = messenger.sendReliable.bind(messenger);
  messenger.sendReliable = async (...args) => {
    const sent = await send(...args) as { response?: Uint8Array };
    if (args[1] !== PROTOCOL_JOIN_REQUEST || sent.response === undefined) return sent;
    const { rejectedGeneration: _unknown, ...answer } = decoded(sent.response);
    return { ...sent, response: encoded(answer) };
  };
}

/** The rejections that the node tells its user from now on. */
export function rejectionsTold(agent: DKGAgent): () => { contextGraphId: string }[] {
  const { mock } = vi.spyOn(agent.eventBus, 'emit');
  return () => mock.calls.flatMap(([event, data]) => (event === DKGEvent.JOIN_REJECTED ? [data as { contextGraphId: string }] : []));
}

/** What the node sends over the join protocol from now on, and to which peer; `answer` once it is known, with its response decoded. */
export function joinMessagesOf(agent: DKGAgent) {
  const { mock } = vi.spyOn(messengerOf(agent), 'sendReliable');
  return () => mock.calls.flatMap(([to, protocol, payload], index) => {
    if (protocol !== PROTOCOL_JOIN_REQUEST) return [];
    const settled = mock.settledResults[index];
    const { response, ...answer } = (settled?.type === 'fulfilled' ? settled.value : {}) as { response?: Uint8Array };
    return [{
      to,
      message: decoded(payload),
      answer: (settled?.type ?? 'incomplete') === 'incomplete' ? undefined
        : { type: settled!.type, ...answer, ...(response === undefined ? {} : { response: decoded(response) }) },
    }];
  });
}

/** The peers that the node asks from now on to prove they are the curator's. */
export function proofQuestionsOf(agent: DKGAgent): () => string[] {
  const { mock } = vi.spyOn(agent.router, 'send');
  return () => mock.calls.flatMap(([peerId, protocol]) => (protocol === PROTOCOL_CURATOR_NODE_PROOF ? [peerId] : []));
}

export const intentsOf = (agent: DKGAgent) => Reflect.get(agent, 'localApprovedAgentByCG') as Map<string, string>;
export const always = () => true;
/** Lets a request that the node sends by itself go on whatever happened meanwhile. */
export const unconditionally: AutomaticJoinRequest = { isNext: always, isWanted: always };

/** Puts a request on record as one that the node sends by itself, without sending it. */
export const startAutomatic = (
  agent: DKGAgent, contextGraphId: string, address: string, generation: string, curatorPeerId: string,
) => agent.setRequesterJoinRequestPending(
  contextGraphId, address, generation, curatorPeerId, undefined, automaticJoinRequest(always),
);

/**
 * Once its next request is on record, the node loses the connection to the curator's and has to dial it before the
 * request can go out. `isDialling` settles when it gets there, and it waits there for `goOn`.
 */
export function dialsBeforeSending(agent: DKGAgent, curator: DKGAgent) {
  const { promise: isDialling, resolve: dials } = Promise.withResolvers<void>();
  const { promise: mayGoOn, resolve: goOn } = Promise.withResolvers<void>();
  const remember = agent.rememberJoinIntent.bind(agent);
  const dial = agent.peerResolver.connect.bind(agent.peerResolver);
  vi.spyOn(agent, 'rememberJoinIntent').mockImplementationOnce(async (...args) => {
    const forgetIntent = await remember(...args);
    vi.spyOn(agent.peerResolver, 'connect').mockImplementation(async (peerId, ...options) => {
      if (peerId === curator.peerId) {
        dials();
        await mayGoOn;
      }
      return dial(peerId, ...options);
    });
    await agent.node.libp2p.hangUp(curator.node.libp2p.peerId);
    return forgetIntent;
  });
  return { isDialling, goOn };
}

/**
 * The curator's node cannot tell who is on the list until this is restored, so it leaves each decision to its user.
 * A list that it only cannot read at the moment would have the member's outbox repeat the request by itself.
 */
export const withoutChain = (curator: DKGAgent) => vi.spyOn(curator, 'resolveSwmRegisteredAuthority')
  .mockResolvedValue({ kind: 'unavailable', reason: 'chain-participant-authority-unsupported', detail: 'no list' } as never);

/** Until the writes are done that wait in the lane of what the user did with a graph. */
export const queuedWrites = (agent: DKGAgent) => (
  agent.enqueueContextGraphSubscriptionPersistWrite(REQUESTER_JOIN_STATE_GRAPH, async () => {})
);

export const joinState = (member: DKGAgent, contextGraphId: string, address: string) => (
  member.readRequesterJoinRequestState(contextGraphId, address)
);
/** The same from the store, not as the node remembers it. */
export const storedJoinState = (member: DKGAgent, contextGraphId: string, address: string) => {
  member.requesterJoinStateCache().clear();
  return joinState(member, contextGraphId, address);
};
/**
 * The names and values that 10.2.5 stores for a request, spelled out: these rows outlive an update of the node. 10.2.7
 * and 10.2.8 also say so when the node has sent the user's request again (`origin`).
 */
export async function storeAsEarlierVersion(
  agent: DKGAgent, contextGraphId: string, address: string, status: string, generation: string, curatorPeerId = 'curator', origin?: 'manual-retry',
): Promise<void> {
  const name = 'urn:dkg:local:requester-join-state';
  const digest = createHash('sha256').update(`${contextGraphId}\u0000${address.toLowerCase()}`).digest('hex');
  await (Reflect.get(agent, 'store') as TripleStore).insert(
    [['status', status], ['generation', generation], ['curator-peer-id', curatorPeerId], ...(origin === undefined ? [] : [['origin', origin]])].map(
      ([predicate, value]) => ({ graph: name, subject: `${name}:${digest}`, predicate: `${name}:${predicate}`, object: `"${value}"` })),
  );
}

export const isApproved = (state: { status: string } | null) => state?.status === 'approved';

/** The next rejection that the node is told of can't be stored. */
export function failsToStoreRejectionOnce(agent: DKGAgent) {
  const store = Reflect.get(agent, 'store') as Required<Pick<TripleStore, 'update'>>;
  const update = store.update.bind(store);
  const failed = vi.fn();
  vi.spyOn(store, 'update').mockImplementation(async (...args) => {
    if (failed.mock.calls.length > 0 || !args[0].includes('"rejected"')) return update(...args);
    failed();
    throw new Error('store busy');
  });
  return failed;
}
