import { ethers, type JsonRpcProvider } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  CONTEXT_GRAPH_POLICY_OBJECT_TYPE_V1,
  CONTEXT_GRAPH_SHARED_PROJECTION_ID_V1,
  DKG_ONTOLOGY,
  computeContextGraphPolicyObjectDigestV1,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  type ContextGraphIdV1,
  type ContextGraphPolicyV1,
  type EvmAddressV1,
  type NetworkIdV1,
  type UnsignedControlEnvelopeV1,
} from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ChainEventDecoderRegistry } from '../../chain/src/chain-index/chain-event-decoders.js';
import {
  chainIndexAuthorityAnchorHolds,
  resolveChainIndexAuthorityAnchor,
} from '../../chain/src/chain-index/chain-index-anchor.js';
import { createChainIndexAuthorityPageSource } from '../../chain/src/chain-index/chain-index-authority-page.js';
import { RpcEndpointsExhaustedError } from '../../chain/src/chain-rpc-transport-error.js';
import { resolveContextGraphAuthorityIndexStaleMs } from '../../chain/src/context-graph-authority-index-projection.js';
import { ContextGraphAuthorityIndex } from '../../chain/src/context-graph-authority-index.js';
import { loadAbi } from '../../chain/src/evm-adapter-abi.js';
import { createEvmContextGraphAuthorityIndexRevisionReaderV1 } from '../../chain/src/evm-context-graph-authority-index-reader.js';
import { MemoryChainEventLogStore } from '../../chain/test/helpers/chain-event-log.js';
import { MemoryAuthorityIndexStore } from '../../chain/test/helpers/context-graph-authority-index.js';
import { DKGAgent } from '../src/index.js';
import { Rfc64CatalogAccessPolicyRegistryV1 } from '../src/rfc64/catalog-access-policy-v1.js';
import { withCurrentRfc64CatalogPolicyV1 } from '../src/rfc64/catalog-transport-authorization-v1.js';

/**
 * A member of a private context graph checks, before and after every catalog
 * message with the approving curator's node, that this curator still owns the
 * graph, and that the node's own agent is still in the member list. Real agent,
 * access registry and chain reader; the chain is scripted.
 */

const CURATOR = `0x${'11'.repeat(20)}` as EvmAddressV1;
const MEMBER = `0x${'22'.repeat(20)}` as EvmAddressV1;
const NEW_OWNER = `0x${'33'.repeat(20)}` as EvmAddressV1;
const CURATOR_PEER = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';
const MEMBER_PEER = '12D3KooWHgiPDA9sub2NCvWnCM1hAgK6YcMpKwKNLRbZHYZF7Wzx';
const OTHER_PEER = '12D3KooWRdP3mMN9KkQCWKFjFxhgpXp8Q2y8zQZkgRYfGQ4bQh3a';
const NETWORK = 'otp:20430' as NetworkIdV1;
const GRAPH = 'members-only' as ContextGraphIdV1;

const DEPLOYMENT = 'evm:31337:0xhub';
const STORAGE = `0x${'cd'.repeat(20)}`;
const SCOPE = `${DEPLOYMENT}:${STORAGE}`;
const DEPLOY_BLOCK = 10;
const storageInterface = new ethers.Interface(loadAbi('ContextGraphStorage'));
const blockHash = (block: number): string => `0x${block.toString(16).padStart(64, '0')}`;

/** A chain with a block a second, and the node's index that follows it every `tickMs`. */
function scriptedChain(tickMs = 6_000) {
  const registrations: { blockNumber: number; topics: string[]; data: string }[] = [];
  const store = new MemoryChainEventLogStore();
  /** Graph 7 as the contract itself answers for it, once it is registered. */
  const graph = { owner: undefined as string | undefined, members: [] as string[] };
  const chain = { nowMs: Date.now(), head: 200, requests: 0, indexRuns: true, endpointFails: false };
  let revision = 0;
  let lastTickMs = 0;
  const request = <T>(answer: () => T): T => {
    chain.requests += 1;
    if (chain.endpointFails) throw new RpcEndpointsExhaustedError('all endpoints failed', 'mixed');
    return answer();
  };
  const row = ({ blockNumber, topics, data }: typeof registrations[number]) => ({
    blockNumber, blockHash: blockHash(blockNumber), transactionHash: blockHash(0xaa), address: STORAGE, topics, data,
  });
  const tick = () => {
    lastTickMs = chain.nowMs;
    store.seed(SCOPE, {
      cursor: {
        revision: revision += 1, lineage: blockHash(1), deploymentBlockNumber: DEPLOY_BLOCK,
        settledBlockNumber: chain.head - 50, settledBlockHash: blockHash(chain.head - 50), topicSetVersion: 'v1',
        head: {
          number: chain.head, hash: blockHash(chain.head),
          timestampSeconds: Math.floor(chain.nowMs / 1_000), fetchedAtMs: chain.nowMs,
        },
      },
      coverage: [{
        family: 'context-graph-authority', address: STORAGE, floorBlock: DEPLOY_BLOCK,
        coveredFromBlock: DEPLOY_BLOCK, coveredThroughBlock: chain.head,
      }],
    }, registrations.map((entry) => ({ ...row(entry), logIndex: 0, settled: true })));
  };
  tick();
  const ages = () => ({
    nowMs: chain.nowMs,
    maxHeadAgeMs: resolveContextGraphAuthorityIndexStaleMs(tickMs),
    headTimestampToleranceMs: 5 * 60_000,
  });
  const source = {
    contractAddress: STORAGE,
    pageSource: createChainIndexAuthorityPageSource({
      scope: SCOPE, store, contractAddress: STORAGE,
      registry: new ChainEventDecoderRegistry().registerContextGraphAuthority(STORAGE, storageInterface),
      readBlockHash: async (block) => request(() => blockHash(block)),
    }),
    resolveAnchor: async (input: { deploymentBlockNumber: number; finalityConfirmations: number }) =>
      resolveChainIndexAuthorityAnchor({
        ...input, ...ages(), state: await store.load(SCOPE), contractAddress: STORAGE,
      }),
    anchorHolds: (anchor: Parameters<typeof chainIndexAuthorityAnchorHolds>[1]) =>
      chainIndexAuthorityAnchorHolds(() => store.load(SCOPE), anchor, ages()),
  };
  const provider = {
    getBlock: async (tag: ethers.BlockTag) => request(() => {
      const number = tag === 'latest' ? chain.head : Number(tag);
      return { number, hash: blockHash(number), timestamp: Math.floor(chain.nowMs / 1_000) };
    }),
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) => request(() => registrations
      .filter(({ blockNumber }) => blockNumber >= fromBlock && blockNumber <= toBlock)
      .map((entry) => ({ ...row(entry), index: 0 }))),
    getNetwork: async () => ({ chainId: 31337n }),
  } as unknown as JsonRpcProvider;
  const reader = createEvmContextGraphAuthorityIndexRevisionReaderV1({
    index: new ContextGraphAuthorityIndex(new MemoryAuthorityIndexStore(), undefined, { tickMs, now: () => chain.nowMs }),
    deploymentId: DEPLOYMENT,
    initialize: async () => undefined,
    requireContextGraphStorage: () => new ethers.Contract(STORAGE, storageInterface, provider),
    readTipProvider: (_label, read) => read(provider),
    resolveContractDeployBlock: async () => ({ blockNumber: DEPLOY_BLOCK, pinned: true }),
    pageSize: () => 2_000,
    finalityConfirmations: () => 1,
    chainEventLogAuthority: () => source,
  });
  reader.snapshots.open();
  return Object.assign(chain, {
    reader,
    graph,
    /** Let `seconds` pass, with their blocks and the index passes that are due. */
    pass(seconds: number) {
      for (let second = 0; second < seconds; second += 1) {
        chain.nowMs += 1_000;
        chain.head += 1;
        if (chain.indexRuns && chain.nowMs - lastTickMs >= tickMs) tick();
      }
    },
    /** Mine a block that registers `nameHash` for `owner`. The index sees it with its next pass. */
    register(nameHash: string, owner: string, members = [owner]) {
      chain.head += 1;
      Object.assign(graph, { owner, members });
      registrations.push({
        blockNumber: chain.head,
        ...storageInterface.encodeEventLog('ContextGraphCreated', [
          7n, owner, nameHash, members, `0x${'44'.repeat(32)}`, 1, 0, `0x${'66'.repeat(20)}`, 7n,
        ]),
      });
    },
  });
}

const agents: DKGAgent[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.stop().catch(() => {})));
});

/** A node whose agent `MEMBER` was approved for the private graph by `CURATOR` on `CURATOR_PEER`. */
async function memberNode(chain: ReturnType<typeof scriptedChain>) {
  const adapter = new MockChainAdapter();
  Reflect.set(adapter, 'contextGraphAuthorityIndexRevisionReader', chain.reader);
  vi.spyOn(adapter, 'getContextGraphLiveAuthority').mockImplementation(async () => ({
    owner: chain.graph.owner, active: chain.graph.owner !== undefined, accessPolicy: 1,
    participantAgents: chain.graph.members,
  }));
  const store = new OxigraphStore();
  const agent = await DKGAgent.create({ name: 'CatalogMember', chainAdapter: adapter, store });
  agents.push(agent);
  vi.spyOn(agent, 'peerId', 'get').mockReturnValue(MEMBER_PEER);
  vi.spyOn(agent, 'listLocalAgents').mockReturnValue([{ agentAddress: MEMBER, mode: 'custodial' }] as never);
  const graph = contextGraphMetaGraphUri(GRAPH);
  const facts = (subject: string, rows: [string, string][]) => rows
    .map(([predicate, object]) => ({ graph, subject, predicate, object }));
  await store.insert([
    ...facts(contextGraphDataGraphUri(GRAPH), [
      [DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH],
      [DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"private"'],
      [DKG_ONTOLOGY.DKG_CREATOR, `did:dkg:agent:${CURATOR_PEER}`],
      [DKG_ONTOLOGY.DKG_CURATOR, `did:dkg:agent:${CURATOR}`],
      [DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, '"unregistered"'],
      [DKG_ONTOLOGY.DKG_ALLOWED_AGENT, `"${CURATOR}"`],
      [DKG_ONTOLOGY.DKG_ALLOWED_AGENT, `"${MEMBER}"`],
    ]),
    ...facts(`did:dkg:agent-delegation:${GRAPH}:${MEMBER}`, [
      [DKG_ONTOLOGY.DKG_DELEGATION_AGENT, `"${MEMBER}"`],
      [DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT, `"${Date.now() - 1_000}"`],
      [DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, `"${MEMBER_PEER}"`],
    ]),
  ]);
  vi.spyOn(agent, 'hasConfirmedMetaState').mockResolvedValue(true);
  vi.spyOn(agent, 'readRequesterJoinRequestState').mockResolvedValue({
    status: 'approved', requestGeneration: `0x${'11'.repeat(32)}`,
    curatorPeerId: CURATOR_PEER, curatorAgentAddress: CURATOR, curatorAuthorityEra: '0',
  });
  (agent as unknown as { localApprovedAgentByCG: Map<string, string> }).localApprovedAgentByCG.set(GRAPH, MEMBER);

  const policy = {
    networkId: NETWORK, contextGraphId: GRAPH, governanceChainId: null, governanceContractAddress: null,
    ownershipTransitionDigest: null, era: '0', version: '0', previousPolicyDigest: null, accessPolicy: 1, publishPolicy: 1,
    publishAuthority: null, publishAuthorityAccountId: '0', projectionId: CONTEXT_GRAPH_SHARED_PROJECTION_ID_V1,
    administrativeDelegationDigest: null,
    source: { kind: 'owner-signed-unregistered', ownerAddress: CURATOR, ownerAuthorityEra: '0' }, effectiveAt: '0', issuedAt: '0',
  } as ContextGraphPolicyV1;
  const policyDigest = computeContextGraphPolicyObjectDigestV1({
    issuer: CURATOR, objectType: CONTEXT_GRAPH_POLICY_OBJECT_TYPE_V1, payload: policy,
    signatureEvidence: { kind: 'none' }, signatureSuite: 'eip191-personal-sign-digest-v1',
  } as unknown as UnsignedControlEnvelopeV1);
  const registry = new Rfc64CatalogAccessPolicyRegistryV1(agent.rfc64CatalogAccessAuthorityV1());
  const accepted = registry.accept({ policy, policyDigest, roster: {
    networkId: NETWORK, contextGraphId: GRAPH, ownershipTransitionDigest: null, era: '0', version: '0',
    previousRosterDigest: null, policyDigest, administrativeDelegationDigest: null, issuedAt: '0',
    members: [CURATOR, MEMBER].map((agentAddress) => ({ agentAddress, roles: ['holder', 'provider'] as ['holder', 'provider'] })),
  } });
  vi.spyOn(agent, 'readAcceptedRfc64CatalogAccessSnapshotV1').mockReturnValue(accepted as never);
  /** One catalog message with both of its checks: whether it was let through. */
  const message = async (remotePeerId = CURATOR_PEER): Promise<boolean> => withCurrentRfc64CatalogPolicyV1(async () => {
    if (await registry.authorize({
      operation: 'announce-inbound', remotePeerId, networkId: NETWORK, contextGraphId: GRAPH, policyDigest,
    }) === null) throw new Error('refused');
  }, () => true).catch(() => false);
  return { agent, message, nameHash: agent.contextGraphNameCommitment(GRAPH) };
}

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
    chain.register(nameHash, NEW_OWNER);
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
    chain.register(nameHash, NEW_OWNER);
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
  chain.register(nameHash, NEW_OWNER);
  // The index has not seen the registration yet, so only the messages still go by the old answer.
  expect(await message()).toBe(true);
  expect(await agent.hasRfc64VerifiedPrivateMembershipV1(GRAPH)).toBe(false);
  expect(await agent.resolveRfc64CatalogLocalAgentAddressV1(GRAPH)).toBeNull();
  expect(await agent.resolveRfc64VerifiedPrivateRosterV1(GRAPH)).toEqual([NEW_OWNER]);

  const adopted = vi.fn((snapshot: unknown) => snapshot);
  vi.spyOn(agent as unknown as { rfc64PublicCatalogServiceV1: unknown }, 'rfc64PublicCatalogServiceV1', 'get').mockReturnValue({
    acceptedPolicySnapshot: () => null, acceptAuthoritativePolicySnapshot: adopted, deactivateReceiverContextGraph: () => undefined,
  });
  Reflect.set(agent.config, 'networkIdentity', { chainId: NETWORK });
  const roster = vi.spyOn(agent, 'resolveRfc64VerifiedPrivateRosterV1');
  await agent.reconcileRfc64CatalogAccessAuthorityV1(GRAPH);
  expect(roster.mock.calls).toEqual([[GRAPH]]);
  expect(adopted).toHaveBeenCalledWith(expect.objectContaining({
    roster: expect.objectContaining({ members: [{ agentAddress: NEW_OWNER, roles: ['holder', 'provider'] }] }),
  }));
});
