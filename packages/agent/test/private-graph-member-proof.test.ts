import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  CONTEXT_GRAPH_POLICY_OBJECT_TYPE_V1,
  CONTEXT_GRAPH_SHARED_PROJECTION_ID_V1,
  DKG_ONTOLOGY,
  PROTOCOL_SYNC_CHANGELOG,
  SYSTEM_CONTEXT_GRAPHS,
  computeContextGraphPolicyObjectDigestV1,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  createOperationContext,
  type ContextGraphIdV1,
  type ContextGraphPolicyV1,
  type EvmAddressV1,
  type NetworkIdV1,
  type OperationContext,
  type UnsignedControlEnvelopeV1,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { DKGAgent, agentFromPrivateKey } from '../src/index.js';
import { buildAgentProfile } from '../src/profile.js';
import { signAgentDelegation } from '../src/auth/agent-delegation.js';
import { joinDelegationScope } from '../src/dkg-agent-helpers.js';
import {
  MAX_NEW_DELEGATIONS_PER_INSERT, MAX_SIGNED_DELEGATIONS_PER_MEMBER, SIGNED_DELEGATION_PREDICATE, SIGNED_PEER_WALLET_TTL_MS, encodeSignedDelegation, provenDelegatees,
  signedPeerWalletsOf,
} from '../src/private-graph-member-proof.js';
import type { ContextGraphMetaRecord } from '../src/internal/context-graph-meta-record.js';
import { RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1 } from '../src/private-roster-version.js';
import { Rfc64CatalogAccessPolicyRegistryV1 } from '../src/rfc64/catalog-access-policy-v1.js';
import { withRfc64CatalogPolicyProbeV1 } from '../src/rfc64/catalog-policy-decision-probe-v1.js';
import { encodeChangelogResponse } from '../src/sync/changelog/wire.js';
import { signedDelegationQuads } from './_helpers/signed-delegation.js';

/**
 * A peer counts as a member of a private context graph only with the member's
 * signature. Real agents over real stores; only the chain is a mock.
 */

const AGENTS_GRAPH = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.AGENTS);
const REMOTE_PEER = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';
const NETWORK = 'otp:20430' as NetworkIdV1;
const PRIVATE_READS = ['fetch-inbound', 'catalog-object-fetch-inbound', 'ka-bundle-fetch-inbound'] as const;

interface Internals {
  peerId: string;
  defaultAgentAddress: string;
  chain: MockChainAdapter;
  computeSyncDigest(...args: unknown[]): Uint8Array;
  authorizeSyncRequest(request: unknown, remotePeerId: string): Promise<boolean>;
  insertSyncedQuadsAndInvalidateListCache(quads: Quad[], options?: unknown): Promise<void>;
  resolveRfc64CatalogRemoteAgentAddressV1(peerId: string, id: string): Promise<EvmAddressV1 | null>;
  getContextGraphAllowedDelegateePeers(id: string): Promise<Map<string, string[]>>;
  getContextGraphAllowedDelegateeKeys(id: string): Promise<Map<string, string[]>>;
  persistAgentToStore(record: ReturnType<typeof agentFromPrivateKey>): Promise<void>;
  storePendingJoinRequest(id: string, delegation: unknown, name?: string): Promise<unknown>;
  approveJoinRequest(id: string, agentAddress: string): Promise<void>;
  refreshMetaFromCurator(id: string): Promise<boolean>;
  resolveCuratorPeerId(id: string): Promise<string | undefined>;
  isPrivateContextGraph(id: string): Promise<boolean>;
  getCgMeta(id: string): Promise<{ allowedAgents: string[]; revokedAgents: string[]; creators: string[]; curators: string[] }>;
  localApprovedAgentByCG: Map<string, string>;
  readRequesterJoinRequestState: unknown;
  readRfc64PrivateRosterVersionV1(id: string): Promise<string>;
  contextGraphMetaProjection: { markDirty(id: string): void };
  buildSyncRequest(id: string, offset: number, limit: number, swm: boolean, peerId: string): Promise<Uint8Array>;
  runChangelogSyncForCg(ctx: OperationContext, peerId: string, id: string): Promise<unknown>;
}

const OTHER_PEER = '12D3KooWRdP3mMN9KkQCWKFjFxhgpXp8Q2y8zQZkgRYfGQ4bQh3a';

const agents: DKGAgent[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(agents.splice(0).map((agent) => agent.stop().catch(() => {})));
});

async function startNode() {
  const owner = ethers.Wallet.createRandom();
  const agent = await DKGAgent.create({
    name: 'MemberProofNode',
    listenPort: 0,
    listenHost: '127.0.0.1',
    store: new OxigraphStore(),
    chainAdapter: new MockChainAdapter('mock:31337', owner.address),
    chainConfig: { operationalKeys: [owner.privateKey] } as never,
    nodeRole: 'core',
    skills: [],
  });
  agents.push(agent);
  await agent.start();
  return { agent, node: agent as unknown as Internals, store: (agent as unknown as { store: TripleStore }).store };
}

async function privateGraph(id: string, registered: boolean, allowedAgents: string[] = []) {
  const started = await startNode();
  await started.agent.createContextGraph({ id, name: 'Private', private: true, allowedAgents });
  if (registered) await started.agent.registerContextGraph(id);
  return started;
}

/** Whether `node` serves a sync request from the remote peer signed by `signer`. */
async function authorized(
  node: Internals,
  signer: ethers.HDNodeWallet,
  contextGraphId: string,
  options: { identityId?: bigint; claimedAgent?: string } = {},
): Promise<boolean> {
  const request = {
    contextGraphId,
    offset: 0,
    limit: 100,
    includeSharedMemory: false,
    targetPeerId: node.peerId,
    requesterPeerId: REMOTE_PEER,
    requestId: ethers.hexlify(ethers.randomBytes(12)),
    issuedAtMs: Date.now(),
    requesterIdentityId: (options.identityId ?? 0n).toString(),
    requesterAgentAddress: options.claimedAgent ?? signer.address,
  };
  const digest = node.computeSyncDigest(
    request.contextGraphId, request.offset, request.limit, request.includeSharedMemory, request.targetPeerId,
    request.requesterPeerId, request.requestId, request.issuedAtMs, request.requesterAgentAddress,
  );
  const signature = ethers.Signature.from(await signer.signMessage(digest));
  return node.authorizeSyncRequest({
    ...request, requesterSignatureR: signature.r, requesterSignatureVS: signature.yParityAndS,
  }, REMOTE_PEER);
}

const rootRow = (id: string, predicate: string, value: string): Quad => ({
  subject: contextGraphDataGraphUri(id), predicate, object: `"${value}"`, graph: contextGraphMetaGraphUri(id),
});

const listVersion = (id: string, value: string): Quad => ({
  ...rootRow(id, RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1, ''), object: `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`,
});

/** The rows older versions store for a delegation, which carry no signature. */
function unsignedDelegationRows(id: string, member: string, opKey: string, peerId = REMOTE_PEER): Quad[] {
  const subject = `did:dkg:agent-delegation:${id}:${member.toLowerCase()}`;
  const row = (predicate: string, object: string): Quad => ({ subject, predicate, object, graph: contextGraphMetaGraphUri(id) });
  return [
    row(DKG_ONTOLOGY.RDF_TYPE, 'https://dkg.network/ontology#AgentDelegation'),
    row(DKG_ONTOLOGY.DKG_DELEGATION_AGENT, `"${member.toLowerCase()}"`),
    row(DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT, `"${Date.now()}"`),
    row(DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, `"${peerId}"`),
    row(DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY, `"${opKey.toLowerCase()}"`),
  ];
}

/** Whether `node` serves the remote peer each kind of private catalog read, with `member` on the roster. */
async function privateReadsAllowed(node: Internals, id: string, member: string): Promise<boolean[]> {
  const ownerAddress = node.defaultAgentAddress.toLowerCase() as EvmAddressV1;
  const policy = {
    networkId: NETWORK, contextGraphId: id as ContextGraphIdV1, governanceChainId: null, governanceContractAddress: null,
    ownershipTransitionDigest: null, era: '0', version: '0', previousPolicyDigest: null, accessPolicy: 1, publishPolicy: 1,
    publishAuthority: null, publishAuthorityAccountId: '0', projectionId: CONTEXT_GRAPH_SHARED_PROJECTION_ID_V1,
    administrativeDelegationDigest: null,
    source: { kind: 'owner-signed-unregistered', ownerAddress, ownerAuthorityEra: '0' }, effectiveAt: '0', issuedAt: '0',
  } as ContextGraphPolicyV1;
  const policyDigest = computeContextGraphPolicyObjectDigestV1({
    issuer: ownerAddress, objectType: CONTEXT_GRAPH_POLICY_OBJECT_TYPE_V1, payload: policy,
    signatureEvidence: { kind: 'none' }, signatureSuite: 'eip191-personal-sign-digest-v1',
  } as unknown as UnsignedControlEnvelopeV1);
  const registry = new Rfc64CatalogAccessPolicyRegistryV1({
    localAgentAddress: ownerAddress,
    resolveRemoteAgentAddress: (peerId, contextGraphId) => node.resolveRfc64CatalogRemoteAgentAddressV1(peerId, contextGraphId),
  });
  const members = [ownerAddress, member.toLowerCase() as EvmAddressV1].sort()
    .map((agentAddress) => ({ agentAddress, roles: ['holder', 'provider'] as ['holder', 'provider'] }));
  registry.accept({ policy, policyDigest, roster: {
    networkId: NETWORK, contextGraphId: id as ContextGraphIdV1, ownershipTransitionDigest: null, era: '0', version: '0',
    previousRosterDigest: null, policyDigest, administrativeDelegationDigest: null, members, issuedAt: '0',
  } });
  return Promise.all(PRIVATE_READS.map(async (operation) => await registry.authorize({
    operation, remotePeerId: REMOTE_PEER, networkId: NETWORK, contextGraphId: id as ContextGraphIdV1, policyDigest,
  }) !== null));
}

describe('the wallet of a catalog peer', () => {
  it('is not taken from an agent profile', async () => {
    const id = 'catalog-peer-profile';
    const member = ethers.Wallet.createRandom();
    const { node, store } = await privateGraph(id, true, [member.address]);
    await store.insert(buildAgentProfile({
      peerId: REMOTE_PEER, name: 'Profile', skills: [], agentAddress: member.address,
    }).quads.map((quad) => ({ ...quad, graph: AGENTS_GRAPH })));

    expect(await node.resolveRfc64CatalogRemoteAgentAddressV1(REMOTE_PEER, id)).toBeNull();
    expect(await privateReadsAllowed(node, id, member.address)).toEqual([false, false, false]);
  }, 60_000);

  it('is not known yet, rather than taken for no member, while the graph\'s metadata is not confirmed', async () => {
    const id = 'catalog-peer-unconfirmed';
    const member = ethers.Wallet.createRandom();
    const { agent, node } = await privateGraph(id, true, [member.address]);
    const confirmed = vi.spyOn(agent, 'hasConfirmedMetaState');
    const lookUp = async () => {
      const probe = { undecided: false };
      const wallet = await withRfc64CatalogPolicyProbeV1(probe, () =>
        node.resolveRfc64CatalogRemoteAgentAddressV1(REMOTE_PEER, id));
      return { wallet, ...probe };
    };

    // An announcement then reports the peer as not checked, and asks about it once more.
    confirmed.mockResolvedValue(false);
    expect(await lookUp()).toEqual({ wallet: null, undecided: true });
    confirmed.mockResolvedValue(true);
    expect(await lookUp()).toEqual({ wallet: null, undecided: false });

    // The member's own signature is enough, whether the metadata is confirmed or not.
    expect(await authorized(node, member, id)).toBe(true);
    confirmed.mockResolvedValue(false);
    expect(await lookUp()).toEqual({ wallet: member.address.toLowerCase(), undecided: false });
  }, 60_000);
});

describe('a metadata page from a peer that is not the curator', () => {
  it.each([['a registered', true], ['an unregistered', false]])('adds nobody to %s private graph', async (_name, registered) => {
    const id = `page-adds-nobody-${registered}`;
    const member = ethers.Wallet.createRandom();
    const { node } = await privateGraph(id, registered, [member.address]);
    const [wallet, participant, identityKey, delegatedKey] = Array.from({ length: 4 }, () => ethers.Wallet.createRandom());
    node.chain.seedIdentity(identityKey.address, 77n);
    node.chain.seedIdentity(delegatedKey.address, 78n);

    await node.insertSyncedQuadsAndInvalidateListCache([
      rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, wallet.address),
      rootRow(id, DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT, participant.address),
      rootRow(id, DKG_ONTOLOGY.DKG_PARTICIPANT_IDENTITY_ID, '77'),
      ...unsignedDelegationRows(id, member.address, delegatedKey.address, OTHER_PEER),
    ], { fromPeerId: REMOTE_PEER });

    expect({
      wallet: await authorized(node, wallet, id),
      participant: await authorized(node, participant, id),
      identity: await authorized(node, identityKey, id, { identityId: 77n }),
      delegated: await authorized(node, delegatedKey, id, { identityId: 78n, claimedAgent: member.address }),
      member: await authorized(node, member, id),
    }).toEqual({ wallet: false, participant: false, identity: false, delegated: false, member: true });
  }, 60_000);
});

describe('a stored delegation without the signature of its agent', () => {
  it.each([['a registered', true], ['an unregistered', false]])('admits neither its key nor its peer to %s private graph', async (_name, registered) => {
    const id = `unsigned-delegation-${registered}`;
    const member = ethers.Wallet.createRandom();
    const { node, store } = await privateGraph(id, registered, [member.address]);
    const [opKey, otherKey] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
    node.chain.seedIdentity(opKey.address, 41n);
    node.chain.seedIdentity(otherKey.address, 42n);

    await store.insert(unsignedDelegationRows(id, member.address, opKey.address, OTHER_PEER));
    expect(await authorized(node, opKey, id, { identityId: 41n, claimedAgent: member.address })).toBe(false);

    await store.insert(unsignedDelegationRows(id, member.address, opKey.address));
    expect(await authorized(node, otherKey, id, { identityId: 42n, claimedAgent: member.address })).toBe(false);
    expect(await node.resolveRfc64CatalogRemoteAgentAddressV1(REMOTE_PEER, id)).toBeNull();
    expect(await privateReadsAllowed(node, id, member.address)).toEqual([false, false, false]);
  }, 60_000);
});

/** A node that holds a private graph another node's wallet curates. */
async function replica(id: string, curator: string, members: string[] = []) {
  const started = await startNode();
  await started.store.insert([
    { ...rootRow(id, DKG_ONTOLOGY.RDF_TYPE, ''), object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH },
    rootRow(id, DKG_ONTOLOGY.DKG_ACCESS_POLICY, 'private'),
    { ...rootRow(id, DKG_ONTOLOGY.DKG_CREATOR, ''), object: `did:dkg:agent:${OTHER_PEER}` },
    { ...rootRow(id, DKG_ONTOLOGY.DKG_CURATOR, ''), object: `did:dkg:agent:${curator.toLowerCase()}` },
    ...[curator, ...members].map((member) => rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, member)),
  ]);
  const askCurator = vi.spyOn(started.node, 'refreshMetaFromCurator').mockResolvedValue(false);
  return { ...started, askCurator };
}

describe('a delegation its agent signed', () => {
  it('admits exactly its key and its peer, on the curator and on a replica', async () => {
    const id = 'signed-delegation';
    const member = ethers.Wallet.createRandom();
    const [opKey, otherKey] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
    const curator = await privateGraph(id, true);
    await curator.node.persistAgentToStore(agentFromPrivateKey(member.privateKey, 'member'));
    await curator.agent.inviteAgentToContextGraph(id, member.address, undefined, await signAgentDelegation({
      agentAddress: member.address, agentPrivateKey: member.privateKey, issuedAtMs: Date.now(), expiresAtMs: Date.now() + 60_000,
      scope: joinDelegationScope(curator.node.chain.deploymentId, id), delegateePeerId: REMOTE_PEER, delegateeOpKey: opKey.address,
    }));
    const copy = await replica(id, curator.node.defaultAgentAddress, [member.address]);
    const stored = await curator.store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${contextGraphMetaGraphUri(id)}> {
      ?s ?p ?o FILTER(STRSTARTS(STR(?s), "did:dkg:agent-delegation:")) } }`);
    await copy.node.insertSyncedQuadsAndInvalidateListCache((stored as { bindings: Record<string, string>[] }).bindings
      .map(({ s, p, o }) => ({ subject: s!, predicate: p!, object: o!, graph: contextGraphMetaGraphUri(id) })), { fromPeerId: OTHER_PEER });

    for (const { node } of [curator, copy]) {
      expect((await node.getContextGraphAllowedDelegateePeers(id)).get(member.address.toLowerCase())).toEqual([REMOTE_PEER]);
      expect((await node.getContextGraphAllowedDelegateeKeys(id)).get(member.address.toLowerCase())).toEqual([opKey.address.toLowerCase()]);
      node.chain.seedIdentity(opKey.address, 41n);
      node.chain.seedIdentity(otherKey.address, 42n);
      expect(await authorized(node, opKey, id, { identityId: 41n, claimedAgent: member.address })).toBe(true);
    }
    expect(await curator.node.resolveRfc64CatalogRemoteAgentAddressV1(REMOTE_PEER, id)).toBe(member.address.toLowerCase());
    expect(await privateReadsAllowed(curator.node, id, member.address)).toEqual([true, true, true]);
    expect(await curator.node.resolveRfc64CatalogRemoteAgentAddressV1(OTHER_PEER, id)).toBeNull();
  }, 60_000);

  it('does not count for another graph, deployment or agent, nor after it expired', async () => {
    const id = 'signed-delegation-bounds';
    const [member, other] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
    const { node, store } = await privateGraph(id, false, [member.address]);
    const deploymentId = node.chain.deploymentId;
    const peersWith = async (signer: ethers.HDNodeWallet, terms: Parameters<typeof signedDelegationQuads>[2]) => {
      const rows = await signedDelegationQuads(id, signer, { peerId: REMOTE_PEER, deploymentId, ...terms });
      await store.insert(rows);
      const peers = (await node.getContextGraphAllowedDelegateePeers(id)).get(member.address.toLowerCase());
      await store.delete(rows);
      return peers;
    };
    expect(await peersWith(member, {})).toEqual([REMOTE_PEER]);
    expect(await peersWith(member, { signedForGraph: 'another-graph' })).toBeUndefined();
    expect(await peersWith(member, { deploymentId: 'another-deployment' })).toBeUndefined();
    expect(await peersWith(other, { storedFor: member.address })).toBeUndefined();
    expect(await peersWith(member, { expiresAtMs: Date.now() - 1 })).toBeUndefined();
    expect(await peersWith(member, { issuedAtMs: Date.now() + 60_000 })).toBeUndefined();
  }, 60_000);

  it('stops counting when it expires or its agent is revoked', async () => {
    const id = 'signed-delegation-ends';
    const member = ethers.Wallet.createRandom();
    const { node, store } = await privateGraph(id, false, [member.address]);
    await store.insert(await signedDelegationQuads(id, member, {
      peerId: REMOTE_PEER, deploymentId: node.chain.deploymentId, expiresAtMs: Date.now() + 60_000,
    }));
    const counts = async () => (await node.getContextGraphAllowedDelegateePeers(id)).size === 1;
    expect(await counts()).toBe(true);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
    expect(await counts()).toBe(false);
    vi.useRealTimers();
    expect(await counts()).toBe(true);
    await node.insertSyncedQuadsAndInvalidateListCache([rootRow(id, DKG_ONTOLOGY.DKG_REVOKED_AGENT, member.address)], { fromPeerId: OTHER_PEER });
    expect(await counts()).toBe(false);
  }, 60_000);

  it('is read from the approved join request where the curator stored it without a signature', async () => {
    const id = 'delegation-of-an-earlier-version';
    const [member, opKey] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
    const { node, store } = await privateGraph(id, false);
    await node.persistAgentToStore(agentFromPrivateKey(member.privateKey, 'member'));
    await node.storePendingJoinRequest(id, await signAgentDelegation({
      agentAddress: member.address, agentPrivateKey: member.privateKey, issuedAtMs: Date.now(), expiresAtMs: Date.now() + 60_000,
      scope: joinDelegationScope(node.chain.deploymentId, id), delegateePeerId: REMOTE_PEER,
      delegateeOpKey: opKey.address,
    }));
    await node.approveJoinRequest(id, member.address);
    await store.deleteByPattern({ graph: contextGraphMetaGraphUri(id), predicate: SIGNED_DELEGATION_PREDICATE });
    expect((await node.getContextGraphAllowedDelegateePeers(id)).get(member.address.toLowerCase())).toEqual([REMOTE_PEER]);
    expect(await node.resolveRfc64CatalogRemoteAgentAddressV1(REMOTE_PEER, id)).toBe(member.address.toLowerCase());

    // A member's node that signs with its node key passes on the curator, and on a replica once it has the signature.
    const copy = await replica(id, node.defaultAgentAddress, [member.address]);
    await copy.store.insert(unsignedDelegationRows(id, member.address, opKey.address));
    for (const host of [node, copy.node]) host.chain.seedIdentity(opKey.address, 41n);
    const passes = (host: Internals) => authorized(host, opKey, id, { identityId: 41n, claimedAgent: member.address });
    expect(await passes(node)).toBe(true);
    expect(await passes(copy.node)).toBe(false);
    expect(await authorized(copy.node, member, id)).toBe(true);
    await copy.store.insert(await signedDelegationQuads(id, member, { opKey: opKey.address, deploymentId: copy.node.chain.deploymentId }));
    copy.node.contextGraphMetaProjection.markDirty(id);
    expect(await passes(copy.node)).toBe(true);

    // The plain rows add nothing to what the request's signature covers.
    await store.insert(unsignedDelegationRows(id, member.address, ethers.Wallet.createRandom().address, OTHER_PEER));
    expect((await node.getContextGraphAllowedDelegateePeers(id)).get(member.address.toLowerCase())).toEqual([REMOTE_PEER]);

    // Rows a peer sends for a join request are not the curator's record.
    const request = `did:dkg:join-request:${id}:${member.address.toLowerCase()}`;
    const status = { subject: request, predicate: 'https://dkg.network/ontology#requestStatus', graph: contextGraphMetaGraphUri(id) };
    await store.delete([{ ...status, object: '"approved"' }]);
    await node.insertSyncedQuadsAndInvalidateListCache([{ ...status, object: '"approved"' }], { fromPeerId: OTHER_PEER });
    await store.insert(unsignedDelegationRows(id, member.address, ethers.Wallet.createRandom().address, OTHER_PEER));
    expect((await node.getContextGraphAllowedDelegateePeers(id)).size).toBe(0);
  }, 60_000);
});

describe('the signed delegations read for one member', () => {
  it('are the newest ones, whatever the case of their subject', async () => {
    const id = 'many-delegations';
    const [member, other] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
    const scope = joinDelegationScope('mock:31337', id);
    const issuedAtMs = Date.now() - 60_000;
    const signed = async (wallet: ethers.HDNodeWallet, age: number) => encodeSignedDelegation(await signAgentDelegation({
      agentAddress: wallet.address, agentPrivateKey: wallet.privateKey, issuedAtMs: issuedAtMs - age, scope, delegateePeerId: `peer-${age}`,
    }));
    const oldestFirst = await Promise.all(Array.from(
      { length: MAX_SIGNED_DELEGATIONS_PER_MEMBER + 4 }, (_, index) => signed(member, MAX_SIGNED_DELEGATIONS_PER_MEMBER + 3 - index),
    ));
    // Newer ones that the member did not sign, from before they were checked, take no one's place.
    const notSigned = await Promise.all(Array.from({ length: 100 }, (_, index) => signed(other, -1 - index)));
    const prefix = `did:dkg:agent-delegation:${id}:`;
    const meta = {
      id, allowedAgents: [member.address, other.address], participantAgents: [], revokedAgents: [],
      delegations: [
        { uri: `${prefix}${member.address}`, signed: oldestFirst.slice(0, 10) },
        { uri: `${prefix}${member.address.toLowerCase()}`, signed: [...notSigned, ...oldestFirst.slice(10)] },
        { uri: `${prefix}${other.address.toLowerCase()}`, signed: [await signed(other, 0)] },
      ],
    } as unknown as ContextGraphMetaRecord;

    const proven = provenDelegatees(meta, 'mock:31337', 'delegateePeerId');

    expect(proven.get(member.address.toLowerCase())).toEqual(
      Array.from({ length: MAX_SIGNED_DELEGATIONS_PER_MEMBER }, (_, age) => `peer-${age}`));
    expect(proven.get(other.address.toLowerCase())).toEqual(['peer-0']);
  });
});

describe('a signed delegation in a page from another peer', () => {
  /** A graph with one member, and rows that state a delegation of that member. */
  async function graphWithMember(id: string) {
    const member = ethers.Wallet.createRandom();
    const { node, store } = await privateGraph(id, false, [member.address]);
    const stated = (signer: ethers.HDNodeWallet, peerId: string, issuedAtMs?: number) => signedDelegationQuads(
      id, signer, { peerId, issuedAtMs, deploymentId: node.chain.deploymentId, storedFor: member.address });
    return {
      member, store, stated,
      page: (rows: Quad[]) => node.insertSyncedQuadsAndInvalidateListCache(rows, { fromPeerId: OTHER_PEER }),
      pageOfCurator: (rows: Quad[]) => {
        signedPeerWalletsOf(node).note(id, OTHER_PEER, node.defaultAgentAddress);
        return node.insertSyncedQuadsAndInvalidateListCache(rows, { fromPeerId: OTHER_PEER });
      },
      peers: async () => (await node.getContextGraphAllowedDelegateePeers(id)).get(member.address.toLowerCase()),
      stored: async () => {
        const result = await store.query(`SELECT ?o WHERE { GRAPH <${contextGraphMetaGraphUri(id)}> { ?s <${SIGNED_DELEGATION_PREDICATE}> ?o } }`);
        return (result as { bindings: unknown[] }).bindings.length;
      },
    };
  }

  it('is stored only if its member signed it, and never displaces one that is', async () => {
    const { member, store, stated, page, peers, stored } = await graphWithMember('delegations-in-a-page');
    await store.insert(await stated(member, REMOTE_PEER, Date.now() - 60_000));
    const other = ethers.Wallet.createRandom();
    const notSigned = await Promise.all(Array.from({ length: MAX_SIGNED_DELEGATIONS_PER_MEMBER }, (_, index) => stated(other, `peer-${index}`)));

    await page([...notSigned.flat(), ...await stated(member, OTHER_PEER)]);

    expect(await peers()).toEqual([OTHER_PEER, REMOTE_PEER]);
    expect(await stored()).toBe(2);
  }, 60_000);

  it('is one of a limited number at once, where those already stored do not count', async () => {
    const { member, stated, page, stored } = await graphWithMember('delegations-at-once');
    const rows = (await Promise.all(Array.from({ length: MAX_NEW_DELEGATIONS_PER_INSERT + 1 }, (_, index) => stated(member, `peer-${index}`)))).flat();

    await page(rows);
    expect(await stored()).toBe(MAX_NEW_DELEGATIONS_PER_INSERT);

    await page(rows);
    expect(await stored()).toBe(MAX_NEW_DELEGATIONS_PER_INSERT + 1);
  }, 60_000);

  it('needs the signature on the curator\'s page as well, where their number is not limited', async () => {
    const { member, stated, pageOfCurator, peers, stored } = await graphWithMember('delegations-of-the-curator');
    const added = (await Promise.all(Array.from({ length: MAX_NEW_DELEGATIONS_PER_INSERT }, (_, index) => stated(member, `peer-${index}`, 1_000)))).flat();

    await pageOfCurator([...await stated(ethers.Wallet.createRandom(), OTHER_PEER), ...added, ...await stated(member, REMOTE_PEER)]);

    expect((await peers())?.[0]).toBe(REMOTE_PEER);
    expect(await peers()).not.toContain(OTHER_PEER);
    expect(await stored()).toBe(MAX_NEW_DELEGATIONS_PER_INSERT + 1);
  }, 60_000);
});

describe('a sync request the wallet of a member signed', () => {
  it('names the wallet of its peer for that graph, for a limited time', async () => {
    const id = 'signed-request-binding';
    const member = ethers.Wallet.createRandom();
    const { agent, node } = await privateGraph(id, true, [member.address]);
    await agent.createContextGraph({ id: 'another-private-graph', name: 'Other', private: true, allowedAgents: [member.address] });
    expect(await node.resolveRfc64CatalogRemoteAgentAddressV1(REMOTE_PEER, id)).toBeNull();

    expect(await authorized(node, member, id)).toBe(true);

    expect(await node.resolveRfc64CatalogRemoteAgentAddressV1(REMOTE_PEER, id)).toBe(member.address.toLowerCase());
    expect(await privateReadsAllowed(node, id, member.address)).toEqual([true, true, true]);
    expect(await node.resolveRfc64CatalogRemoteAgentAddressV1(OTHER_PEER, id)).toBeNull();
    expect(await node.resolveRfc64CatalogRemoteAgentAddressV1(REMOTE_PEER, 'another-private-graph')).toBeNull();

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + SIGNED_PEER_WALLET_TTL_MS + 1 });
    expect(await node.resolveRfc64CatalogRemoteAgentAddressV1(REMOTE_PEER, id)).toBeNull();
  }, 60_000);

  it('names nobody when the signer is no member or a node key', async () => {
    const id = 'signed-request-no-binding';
    const member = ethers.Wallet.createRandom();
    const { node, store } = await privateGraph(id, false, [member.address]);
    expect(await authorized(node, ethers.Wallet.createRandom(), id)).toBe(false);
    expect(await node.resolveRfc64CatalogRemoteAgentAddressV1(REMOTE_PEER, id)).toBeNull();

    const opKey = ethers.Wallet.createRandom();
    node.chain.seedIdentity(opKey.address, 41n);
    await store.insert(await signedDelegationQuads(id, member, { opKey: opKey.address, deploymentId: node.chain.deploymentId }));
    expect(await authorized(node, opKey, id, { identityId: 41n, claimedAgent: member.address })).toBe(true);
    expect(await node.resolveRfc64CatalogRemoteAgentAddressV1(REMOTE_PEER, id)).toBeNull();
  }, 60_000);

  it('is what a node with an on-chain identity sends for its own member', async () => {
    const { agent, node } = await privateGraph('own-member-graph', false);
    node.chain.seedIdentity(node.chain.signerAddress, 9n);
    const sent = async (id: string) => JSON.parse(new TextDecoder().decode(await node.buildSyncRequest(id, 0, 10, false, OTHER_PEER)));
    expect(await node.chain.getIdentityId()).toBeGreaterThan(0n);
    expect(await sent('own-member-graph')).toMatchObject({ requesterIdentityId: '0', requesterAgentAddress: agent.getDefaultAgentAddress() });
    expect((await sent('a-graph-it-is-no-member-of')).requesterIdentityId).not.toBe('0');

    // A private graph whose list names others only: the node key signs, as before.
    const listed = await replica('a-graph-of-others', ethers.Wallet.createRandom().address);
    listed.node.chain.seedIdentity(listed.node.chain.signerAddress, 9n);
    const request = JSON.parse(new TextDecoder().decode(await listed.node.buildSyncRequest('a-graph-of-others', 0, 10, false, OTHER_PEER)));
    expect(request.requesterIdentityId).toBe('9');
  }, 60_000);
});

describe('the member list of a private graph on a replica', () => {
  it('takes this node\'s own agents and revocations from any peer, and asks the curator for the rest', async () => {
    const id = 'replica-page';
    const [curator, member, added] = Array.from({ length: 3 }, () => ethers.Wallet.createRandom());
    const { node, askCurator } = await replica(id, curator.address, [member.address]);
    await node.insertSyncedQuadsAndInvalidateListCache([rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, member.address)], { fromPeerId: REMOTE_PEER });
    askCurator.mockClear(); // The list held since before the start was asked about once.
    const page = (rows: Quad[]) => node.insertSyncedQuadsAndInvalidateListCache(rows, { fromPeerId: REMOTE_PEER });

    await page([rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, member.address), rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, node.defaultAgentAddress)]);
    expect((await node.getCgMeta(id)).allowedAgents).toContain(node.defaultAgentAddress);
    expect(askCurator).not.toHaveBeenCalled();

    await page([rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, added.address)]);
    expect((await node.getCgMeta(id)).allowedAgents).not.toContain(added.address);
    expect(askCurator).toHaveBeenCalledExactlyOnceWith(id);

    await page([rootRow(id, DKG_ONTOLOGY.DKG_REVOKED_AGENT, member.address)]);
    expect(await authorized(node, member, id)).toBe(false);
  }, 60_000);

  it('is checked with the curator once after a start when it was held before', async () => {
    const [curator, member] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
    const { node, store, askCurator } = await replica('held-list', curator.address, [member.address]);
    const page = async (id: string, peer = REMOTE_PEER) => {
      await node.insertSyncedQuadsAndInvalidateListCache([rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, curator.address)], { fromPeerId: peer });
      await new Promise((resolve) => setImmediate(resolve));
      return askCurator.mock.calls.length;
    };
    expect(await page('held-list')).toBe(1);
    expect(await page('held-list')).toBe(1);
    // No answer: again after an hour, and never again once the curator answered.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 60_000 });
    askCurator.mockResolvedValue(true);
    expect(await page('held-list')).toBe(2);
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect(await page('held-list')).toBe(2);
    vi.useRealTimers();

    // Nobody but the curator on it, a chain roster beside it, or two creators to choose from: nothing to ask.
    const hold = (id: string, members: string[], extra: Quad[] = []) => store.insert([
      { ...rootRow(id, DKG_ONTOLOGY.RDF_TYPE, ''), object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH },
      rootRow(id, DKG_ONTOLOGY.DKG_ACCESS_POLICY, 'private'),
      { ...rootRow(id, DKG_ONTOLOGY.DKG_CREATOR, ''), object: `did:dkg:agent:${OTHER_PEER}` },
      { ...rootRow(id, DKG_ONTOLOGY.DKG_CURATOR, ''), object: `did:dkg:agent:${curator.address.toLowerCase()}` },
      ...members.map((address) => rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, address)), ...extra,
    ]);
    await hold('curator-only', [curator.address]);
    await hold('two-creators', [member.address], [
      { ...rootRow('two-creators', DKG_ONTOLOGY.DKG_CREATOR, ''), object: `did:dkg:agent:${REMOTE_PEER}` },
    ]);
    await hold('on-chain', [member.address], [rootRow('on-chain', `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`, '7')]);
    for (const id of ['curator-only', 'two-creators', 'on-chain']) expect(await page(id), id).toBe(2);

    // A list this run learned from the curator's own page needs no check either.
    expect(await authorized(node, curator, 'curator-only')).toBe(true);
    await page('curator-only');
    await store.insert([rootRow('curator-only', DKG_ONTOLOGY.DKG_ALLOWED_AGENT, member.address)]);
    node.contextGraphMetaProjection.markDirty('curator-only');
    expect(await page('curator-only')).toBe(2);
  }, 60_000);

  it('is taken from a peer whose sync request the curator\'s wallet signed', async () => {
    const id = 'replica-curator-page';
    const [curator, member, added] = Array.from({ length: 3 }, () => ethers.Wallet.createRandom());
    const { node } = await replica(id, curator.address, [member.address]);
    const page = () => node.insertSyncedQuadsAndInvalidateListCache(
      [rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, added.address)], { fromPeerId: REMOTE_PEER });

    expect(await authorized(node, member, id)).toBe(true);
    await page();
    expect(await authorized(node, added, id)).toBe(false);

    expect(await authorized(node, curator, id)).toBe(true);
    await page();
    expect(await authorized(node, added, id)).toBe(true);
  }, 60_000);

  it('is taken from the peer that approved this node, which is also the one it asks', async () => {
    const id = 'replica-approved-page';
    const [curator, added] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
    const { node } = await replica(id, curator.address);
    expect(await node.resolveCuratorPeerId(id)).toBe(OTHER_PEER);
    node.localApprovedAgentByCG.set(id, node.defaultAgentAddress.toLowerCase());
    let status: string | undefined;
    node.readRequesterJoinRequestState = async () => (status === undefined ? null : { status, requestGeneration: 'g', curatorPeerId: REMOTE_PEER });
    const page = () => node.insertSyncedQuadsAndInvalidateListCache(
      [rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, added.address)], { fromPeerId: REMOTE_PEER });
    for (status of [undefined, 'pending']) {
      await page();
      expect(await authorized(node, added, id)).toBe(false);
      expect(await node.resolveCuratorPeerId(id)).toBe(OTHER_PEER);
    }

    status = 'approved';
    await page();
    expect(await authorized(node, added, id)).toBe(true);
    expect(await node.resolveCuratorPeerId(id)).toBe(REMOTE_PEER);
  }, 60_000);

  it('keeps the curator and the creator it holds, and asks the creator the curator\'s wallet signed on', async () => {
    const id = 'replica-owner-rows';
    const [curator, other] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
    const { node, store } = await replica(id, curator.address);
    const did = (predicate: string, value: string): Quad => ({ ...rootRow(id, predicate, ''), object: `did:dkg:agent:${value}` });
    await node.insertSyncedQuadsAndInvalidateListCache([
      did(DKG_ONTOLOGY.DKG_CREATOR, REMOTE_PEER), did(DKG_ONTOLOGY.DKG_CURATOR, other.address.toLowerCase()),
    ], { fromPeerId: REMOTE_PEER });
    expect(await node.getCgMeta(id)).toMatchObject({
      creators: [`did:dkg:agent:${OTHER_PEER}`], curators: [`did:dkg:agent:${curator.address.toLowerCase()}`],
    });

    await store.delete([did(DKG_ONTOLOGY.DKG_CREATOR, OTHER_PEER)]);
    await store.insert([did(DKG_ONTOLOGY.DKG_CREATOR, 'aaa-first'), did(DKG_ONTOLOGY.DKG_CREATOR, REMOTE_PEER), did(DKG_ONTOLOGY.DKG_CREATOR, 'zzz-last')]);
    expect(await authorized(node, curator, id)).toBe(true);
    expect(await node.resolveCuratorPeerId(id)).toBe(REMOTE_PEER);
  }, 60_000);

  it('keeps a graph without a policy private when it takes none of the rows that made it so', async () => {
    const id = 'replica-without-policy';
    const { node } = await startNode();
    await node.insertSyncedQuadsAndInvalidateListCache(
      [rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, ethers.Wallet.createRandom().address)], { fromPeerId: REMOTE_PEER });
    expect(await node.isPrivateContextGraph(id)).toBe(true);
    expect(await authorized(node, ethers.Wallet.createRandom(), id)).toBe(false);
  }, 60_000);

  it('has the version its curator gave it; a newer one in another page asks the curator', async () => {
    const id = 'replica-list-version';
    const curator = ethers.Wallet.createRandom();
    const { node, askCurator } = await replica(id, curator.address);
    const page = async (value: string) => {
      await node.insertSyncedQuadsAndInvalidateListCache([listVersion(id, value)], { fromPeerId: REMOTE_PEER });
      return { held: await node.readRfc64PrivateRosterVersionV1(id), asked: askCurator.mock.calls.length };
    };
    expect(await page('1000')).toEqual({ held: '0', asked: 1 });

    expect(await authorized(node, curator, id)).toBe(true);
    expect(await page('1000')).toEqual({ held: '1000', asked: 1 });

    signedPeerWalletsOf(node).note(id, REMOTE_PEER, ethers.Wallet.createRandom().address);
    expect(await page('1000')).toEqual({ held: '1000', asked: 1 });
    expect(await page('999')).toEqual({ held: '1000', asked: 1 });
    expect(await page('none')).toEqual({ held: '1000', asked: 1 });
    expect(await page('1001')).toEqual({ held: '1000', asked: 2 });
  }, 60_000);

  it('gets its next version from the curator\'s own node, whatever other pages say', async () => {
    const id = 'curator-list-version';
    const { agent, node } = await privateGraph(id, false);
    const addMember = async () => {
      const member = ethers.Wallet.createRandom();
      await node.persistAgentToStore(agentFromPrivateKey(member.privateKey, 'member'));
      await agent.inviteAgentToContextGraph(id, member.address);
      return BigInt(await node.readRfc64PrivateRosterVersionV1(id));
    };
    const first = await addMember();
    expect(first).toBeGreaterThan(0n);

    await node.insertSyncedQuadsAndInvalidateListCache([listVersion(id, '9999999999999')], { fromPeerId: REMOTE_PEER });
    expect(await node.readRfc64PrivateRosterVersionV1(id)).toBe(String(first));

    expect(await addMember()).toBeGreaterThan(first);
  }, 60_000);

  it('leaves the list of a public graph as it was', async () => {
    const id = 'public-page';
    const writer = ethers.Wallet.createRandom();
    const { agent, node } = await startNode();
    await agent.createContextGraph({ id, name: 'Public' });
    await node.insertSyncedQuadsAndInvalidateListCache([rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, writer.address)], { fromPeerId: REMOTE_PEER });
    expect((await node.getCgMeta(id)).allowedAgents).toContain(writer.address);
    expect(await node.isPrivateContextGraph(id)).toBe(false);
  }, 60_000);

  it('keeps every writer of a public graph when a peer reports its metadata as changed', async () => {
    const id = 'public-change';
    const [curator, second, added, inChangelogOnly] = [1, 2, 3, 4].map(() => ethers.Wallet.createRandom().address);
    const { agent, node, store } = await startNode();
    // The definition is in the graph's own metadata only.
    const metadata = (...writers: string[]): Quad[] => [
      { ...rootRow(id, DKG_ONTOLOGY.RDF_TYPE, ''), object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH },
      rootRow(id, DKG_ONTOLOGY.DKG_ACCESS_POLICY, 'public'),
      { ...rootRow(id, DKG_ONTOLOGY.DKG_CREATOR, ''), object: `did:dkg:agent:${OTHER_PEER}` },
      { ...rootRow(id, DKG_ONTOLOGY.DKG_CURATOR, ''), object: `did:dkg:agent:${curator!.toLowerCase()}` },
      ...writers.map((writer) => rootRow(id, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, writer)),
    ];
    await store.insert(metadata(curator!, second!));
    // The peer answers the changelog with the whole metadata graph, and an ordinary sync with another list, so that the
    // writers show which of the two counts. Nobody else answers.
    const [inChangelog, current] = [metadata(curator!, second!, inChangelogOnly!), metadata(curator!, second!, added!)];
    const send = vi.spyOn((agent as unknown as { messenger: { sendToPeer(...args: unknown[]): Promise<Uint8Array> } }).messenger, 'sendToPeer')
      .mockImplementation(async (_peer, protocol) => {
        if (protocol !== PROTOCOL_SYNC_CHANGELOG) throw new Error('offline');
        return encodeChangelogResponse({ kind: 'delta', era: 'era', headSeq: 1, nextSeq: 1, records: [{
          seq: 1, graph: contextGraphMetaGraphUri(id), op: 'upsert',
          quads: inChangelog.map(({ subject, predicate, object, graph }) => (
            `<${subject}> <${predicate}> ${object.startsWith('"') ? object : `<${object}>`} <${graph}> .`)).join('\n'),
        }] });
      });
    const ordinarySync = vi.spyOn(agent, 'fetchSyncPages').mockImplementation(async (_ctx, _peer, _id, _shared, phase) => ({
      quads: phase === 'meta' ? current : [], bytesReceived: 0, resumedFromOffset: 0, nextOffset: 0,
      checkpointKey: phase, completed: true, timedOut: false,
    }));
    const dropped = vi.spyOn(store, 'dropGraph');

    await node.runChangelogSyncForCg(createOperationContext('sync'), REMOTE_PEER, id);
    expect(send.mock.calls.some(([peer, protocol]) => peer === REMOTE_PEER && protocol === PROTOCOL_SYNC_CHANGELOG)).toBe(true);
    expect(ordinarySync.mock.calls.map(([, ...asked]) => asked.slice(0, 5)))
      .toContainEqual([REMOTE_PEER, id, false, 'meta', contextGraphMetaGraphUri(id)]);
    expect(dropped).not.toHaveBeenCalled();
    expect((await node.getCgMeta(id)).allowedAgents.sort()).toEqual([curator, second, added].sort());
  }, 60_000);
});
