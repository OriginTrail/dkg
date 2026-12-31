// SPDX-License-Identifier: Apache-2.0

import { ethers, type JsonRpcProvider } from 'ethers';
import { vi } from 'vitest';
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
import { ChainEventDecoderRegistry } from '../../../chain/src/chain-index/chain-event-decoders.js';
import {
  chainIndexAuthorityAnchorHolds,
  resolveChainIndexAuthorityAnchor,
} from '../../../chain/src/chain-index/chain-index-anchor.js';
import { createChainIndexAuthorityPageSource } from '../../../chain/src/chain-index/chain-index-authority-page.js';
import { RpcEndpointsExhaustedError } from '../../../chain/src/chain-rpc-transport-error.js';
import { resolveContextGraphAuthorityIndexStaleMs } from '../../../chain/src/context-graph-authority-index-projection.js';
import { ContextGraphAuthorityIndex } from '../../../chain/src/context-graph-authority-index.js';
import { loadAbi } from '../../../chain/src/evm-adapter-abi.js';
import { createEvmContextGraphAuthorityIndexRevisionReaderV1 } from '../../../chain/src/evm-context-graph-authority-index-reader.js';
import { MemoryChainEventLogStore } from '../../../chain/test/helpers/chain-event-log.js';
import { MemoryAuthorityIndexStore } from '../../../chain/test/helpers/context-graph-authority-index.js';
import { DKGAgent } from '../../src/index.js';
import { Rfc64CatalogAccessPolicyRegistryV1 } from '../../src/rfc64/catalog-access-policy-v1.js';
import { withCurrentRfc64CatalogPolicyV1 } from '../../src/rfc64/catalog-transport-authorization-v1.js';

export const CURATOR = `0x${'11'.repeat(20)}` as EvmAddressV1;
export const MEMBER = `0x${'22'.repeat(20)}` as EvmAddressV1;
export const NEW_OWNER = `0x${'33'.repeat(20)}` as EvmAddressV1;
export const CURATOR_PEER = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';
export const MEMBER_PEER = '12D3KooWHgiPDA9sub2NCvWnCM1hAgK6YcMpKwKNLRbZHYZF7Wzx';
export const OTHER_PEER = '12D3KooWRdP3mMN9KkQCWKFjFxhgpXp8Q2y8zQZkgRYfGQ4bQh3a';
export const NETWORK = 'otp:20430' as NetworkIdV1;
export const GRAPH = 'members-only' as ContextGraphIdV1;

const DEPLOYMENT = 'evm:31337:0xhub';
const STORAGE = `0x${'cd'.repeat(20)}`;
const SCOPE = `${DEPLOYMENT}:${STORAGE}`;
const DEPLOY_BLOCK = 10;
const storageInterface = new ethers.Interface(loadAbi('ContextGraphStorage'));
const blockHash = (block: number): string => `0x${block.toString(16).padStart(64, '0')}`;

/** A chain with a block a second, and the node's index that follows it every `tickMs`. */
export function scriptedChain(tickMs = 6_000) {
  const registrations: { blockNumber: number; topics: string[]; data: string }[] = [];
  const store = new MemoryChainEventLogStore();
  /** Graph 7 as the contract itself answers for it, once it is registered. */
  const graph = { owner: undefined as string | undefined, members: [] as string[], nameHash: null as string | null };
  const chain = { nowMs: Date.now(), head: 200, requests: 0, indexRuns: true, endpointFails: false,
    /** What each request waits for first, such as a limit of the requests a second. */
    admit: async (): Promise<void> => undefined,
  };
  let revision = 0;
  let lastTickMs = 0;
  const request = async <T>(answer: () => T): Promise<T> => {
    await chain.admit();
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
    // `getLatestContextGraphId()`, the one view that is read here: the graph of this chain has the number 7.
    call: async () => request(() => ethers.toBeHex(registrations.length === 0 ? 0 : 7, 32)),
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
      Object.assign(graph, { owner, members, nameHash: nameHash.toLowerCase() });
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
export async function stopMemberNodes(): Promise<void> {
  await Promise.all(agents.splice(0).map((agent) => agent.stop().catch(() => {})));
}

export interface GraphMember { readonly address: EvmAddressV1; readonly peerId: string }

/**
 * A node whose agent, `MEMBER` unless named otherwise, was approved for the private graphs by `CURATOR` on
 * `CURATOR_PEER`. `others` are further members, whose nodes the graphs' definitions name.
 */
export async function memberNode(
  chain: ReturnType<typeof scriptedChain>,
  { graphs = [GRAPH], self = { address: MEMBER, peerId: MEMBER_PEER }, others = [] }: {
    graphs?: readonly ContextGraphIdV1[]; self?: GraphMember; others?: readonly GraphMember[];
  } = {},
) {
  const adapter = new MockChainAdapter();
  Reflect.set(adapter, 'contextGraphAuthorityIndexRevisionReader', chain.reader);
  vi.spyOn(adapter, 'getContextGraphLiveAuthority').mockImplementation(async () => ({
    owner: chain.graph.owner, active: chain.graph.owner !== undefined, accessPolicy: 1,
    participantAgents: chain.graph.members,
  }));
  vi.spyOn(adapter, 'readContextGraphStorageRange').mockImplementation(async () => ({
    storageAddress: STORAGE, anchorBlockNumber: chain.head, anchorBlockHash: blockHash(chain.head), latestId: 7n, nextId: 8n,
    entries: chain.graph.owner === undefined ? [] : [{
      contextGraphId: '7', owner: chain.graph.owner.toLowerCase(), active: true, createdAt: 1, accessPolicy: 1, publishPolicy: 0,
      publishAuthority: null, nameHash: chain.graph.nameHash,
    }],
  }));
  const store = new OxigraphStore();
  const agent = await DKGAgent.create({ name: 'CatalogMember', chainAdapter: adapter, store });
  agents.push(agent);
  vi.spyOn(agent, 'peerId', 'get').mockReturnValue(self.peerId);
  vi.spyOn(agent, 'listLocalAgents').mockReturnValue([{ agentAddress: self.address, mode: 'custodial' }] as never);
  for (const contextGraphId of graphs) {
    const graph = contextGraphMetaGraphUri(contextGraphId);
    const facts = (subject: string, rows: [string, string][]) => rows
      .map(([predicate, object]) => ({ graph, subject, predicate, object }));
    await store.insert([
      ...facts(contextGraphDataGraphUri(contextGraphId), [
        [DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH],
        [DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"private"'],
        [DKG_ONTOLOGY.DKG_CREATOR, `did:dkg:agent:${CURATOR_PEER}`],
        [DKG_ONTOLOGY.DKG_CURATOR, `did:dkg:agent:${CURATOR}`],
        [DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, '"unregistered"'],
        ...[CURATOR, self.address, ...others.map(({ address }) => address)]
          .map((address): [string, string] => [DKG_ONTOLOGY.DKG_ALLOWED_AGENT, `"${address}"`]),
      ]),
      ...[self, ...others].flatMap(({ address, peerId }) => facts(`did:dkg:agent-delegation:${contextGraphId}:${address}`, [
        [DKG_ONTOLOGY.DKG_DELEGATION_AGENT, `"${address}"`],
        [DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT, `"${Date.now() - 1_000}"`],
        [DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, `"${peerId}"`],
      ])),
    ]);
  }
  vi.spyOn(agent, 'hasConfirmedMetaState').mockResolvedValue(true);
  vi.spyOn(agent, 'readRequesterJoinRequestState').mockResolvedValue({
    status: 'approved', requestGeneration: `0x${'11'.repeat(32)}`,
    curatorPeerId: CURATOR_PEER, curatorAgentAddress: CURATOR, curatorAuthorityEra: '0',
  });
  const approvedAgents = (agent as unknown as { localApprovedAgentByCG: Map<string, string> }).localApprovedAgentByCG;
  for (const contextGraphId of graphs) approvedAgents.set(contextGraphId, self.address);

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
    members: [CURATOR, self.address, ...others.map(({ address }) => address)].sort().map((agentAddress) => ({ agentAddress, roles: ['holder', 'provider'] as ['holder', 'provider'] })),
  } });
  vi.spyOn(agent, 'readAcceptedRfc64CatalogAccessSnapshotV1').mockReturnValue(accepted as never);
  /** One catalog message with both of its checks: whether it was let through. */
  const message = async (remotePeerId = CURATOR_PEER): Promise<boolean> => withCurrentRfc64CatalogPolicyV1(async () => {
    if (await registry.authorize({
      operation: 'announce-inbound', remotePeerId, networkId: NETWORK, contextGraphId: GRAPH, policyDigest,
    }) === null) throw new Error('refused');
  }, () => true).catch(() => false);
  return { agent, registry, message, nameHash: agent.contextGraphNameCommitment(GRAPH) };
}
