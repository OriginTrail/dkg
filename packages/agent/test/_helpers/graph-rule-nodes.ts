// SPDX-License-Identifier: Apache-2.0
/**
 * Two or three real agents over libp2p on 127.0.0.1 and one in-memory chain, for
 * the rules on graph names, registrations and authors: what one node asks another
 * one for as bytes on the wire, and what a node then holds and answers.
 */
import { ethers } from 'ethers';
import { expect, vi } from 'vitest';
import {
  PROTOCOL_SWM_UPDATE,
  PROTOCOL_SYNC,
  contextGraphDataUri,
  contextGraphSharedMemoryMetaUri,
  contextGraphSharedMemoryTopic,
} from '@origintrail-official/dkg-core';
import type { DKGAgent } from '../../src/index.js';
import type { SyncRequestEnvelope } from '../../src/sync/auth/request-build.js';
import { generateSubGraphRegistration } from '@origintrail-official/dkg-publisher';
import { eventually, messengerOf, startNode, type sharedChain } from './listed-member-nodes.js';

export type RuleNode = Awaited<ReturnType<typeof startNode>>;
export const NAME = 'http://schema.org/name';

/** A statement whose object is the text that a test looks for. */
export const statement = (text: string) => ({
  subject: `urn:test:rule:${text.replace(/[^A-Za-z0-9]/g, '-')}`, predicate: NAME, object: `"${text}"`,
});

/** Create an asset with one statement, and share it. */
export async function shareText(
  node: DKGAgent, contextGraphId: string, name: string, text: string, subGraphName?: string,
): Promise<void> {
  const scope = subGraphName === undefined ? {} : { subGraphName };
  await node.assertion.create(contextGraphId, name, scope);
  await node.assertion.write(contextGraphId, name, [statement(text)], scope);
  await node.assertion.promote(contextGraphId, name, scope);
}

type QueryOptions = NonNullable<Parameters<DKGAgent['query']>[1]>;

/** Every text the caller reads with these options; a refusal of any kind reads nothing. */
export async function textsRead(node: DKGAgent, options: QueryOptions): Promise<string[]> {
  const result = await node.query(`SELECT ?text WHERE { ?s <${NAME}> ?text }`, options)
    .catch(() => ({ bindings: [] as Record<string, unknown>[] }));
  return result.bindings.map((row) => String(row['text'])).sort();
}

/** The graphs under a graph's name that hold this text in the node's own store. */
export async function graphsHolding(node: DKGAgent, contextGraphId: string, text: string): Promise<string[]> {
  const result = await node.store.query(`SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p "${text}" } }`);
  if (result.type !== 'bindings') throw new Error('the store answered another kind of query');
  const root = contextGraphDataUri(contextGraphId);
  return result.bindings.map((row) => String(row['g'])).filter((graph) => graph === root || graph.startsWith(`${root}/`));
}

/** One page of a sync, asked by `asker` over the wire and signed by its own agent. */
export async function askSync(
  asker: RuleNode, keeper: RuleNode, contextGraphId: string,
  request: Partial<Pick<SyncRequestEnvelope, 'phase' | 'includeSharedMemory' | 'snapshotRef'>> = {},
): Promise<string> {
  const envelope: SyncRequestEnvelope = {
    contextGraphId, offset: 0, limit: 500, includeSharedMemory: request.includeSharedMemory ?? true,
    targetPeerId: keeper.agent.peerId, requesterPeerId: asker.agent.peerId,
    requestId: ethers.hexlify(ethers.randomBytes(12)), issuedAtMs: Date.now(),
    requesterIdentityId: '0', requesterAgentAddress: asker.address,
    phase: request.phase ?? 'data',
    ...(request.snapshotRef === undefined ? {} : { snapshotRef: request.snapshotRef }),
  };
  const digest = asker.agent.computeSyncDigest(
    envelope.contextGraphId, envelope.offset, envelope.limit, envelope.includeSharedMemory,
    envelope.targetPeerId!, envelope.requesterPeerId, envelope.requestId, envelope.issuedAtMs, envelope.requesterAgentAddress,
  );
  const signature = ethers.Signature.from(await keyOf(asker).signMessage(digest));
  const bytes = await asker.agent.router.send(keeper.agent.peerId, PROTOCOL_SYNC, new TextEncoder().encode(JSON.stringify({
    ...envelope, requesterSignatureR: signature.r, requesterSignatureVS: signature.yParityAndS,
  })));
  return new TextDecoder().decode(bytes);
}

/** The signing key of the node's own agent. */
export function keyOf(node: RuleNode): ethers.Wallet {
  const record = node.agent.listLocalAgents().find(({ agentAddress }) => agentAddress === node.address);
  const agents = Reflect.get(node.agent, 'localAgents') as Map<string, { privateKey?: string }>;
  return new ethers.Wallet(agents.get(record?.agentAddress ?? node.address)!.privateKey!);
}

/** Send a share as bytes on the direct way; the reply is empty when the receiver stored it. */
export async function sendShare(from: DKGAgent, to: DKGAgent, bytes: Uint8Array): Promise<Uint8Array> {
  const sent = await messengerOf(from).sendReliable(to.peerId, PROTOCOL_SWM_UPDATE, bytes) as { delivered: boolean; response: Uint8Array };
  expect(sent).toMatchObject({ delivered: true });
  return sent.response;
}

/** A public graph on chain, made by `owner` on its own node, with these sub-graphs. */
export async function publicGraph(owner: RuleNode, contextGraphId: string, subGraphs: readonly string[] = []): Promise<string> {
  await owner.agent.createContextGraph({ id: contextGraphId, name: contextGraphId, accessPolicy: 0, callerAgentAddress: owner.address });
  const { onChainId } = await owner.agent.registerContextGraph(contextGraphId, { callerAgentAddress: owner.address });
  for (const name of subGraphs) await owner.agent.createSubGraph(contextGraphId, name);
  return String(onChainId);
}

/** Follow a public graph as the subscribe route does, until `owner` sees the node on the graph's topic. */
export async function followPublicGraph(node: RuleNode, owner: RuleNode, contextGraphId: string, onChainId: string): Promise<void> {
  expect(await askToFollow(node, contextGraphId, 'allowed')).toMatchObject({ outcome: 'allowed', reason: 'chain-public' });
  await startFollowing(node, owner, contextGraphId, onChainId);
}

/** The answer of the check before a graph is followed on request, once it is `awaited` or the wait is over. */
export async function askToFollow(node: RuleNode, contextGraphId: string, awaited: 'allowed' | 'denied') {
  return eventually(() => node.agent.resolveContextGraphSubscriptionBootstrapAuthority(contextGraphId, {
    callerAgentAddress: node.address.toLowerCase(), allowSubscriptionFallback: false,
  }), (decision) => decision.outcome === awaited);
}

/** Follow a public graph without that check, as a node does that has followed it since before. */
export async function startFollowing(node: RuleNode, owner: RuleNode, contextGraphId: string, onChainId: string): Promise<void> {
  node.agent.subscribeToContextGraph(contextGraphId, { syncMode: 'always-on', onChainId });
  await node.agent.reconcileRfc64CatalogResponsibilityV1(contextGraphId);
  const definition = await eventually(
    () => node.agent.bootstrapRfc64CatalogContextGraphMetadataFromPeersV1(contextGraphId, undefined, { contextGraphId, onChainId })
      .catch((error: unknown) => String(error)),
    (outcome) => ['fetched', 'chain-attested', 'already-confirmed'].includes(outcome),
  );
  expect(['fetched', 'chain-attested', 'already-confirmed']).toContain(definition);
  const topic = contextGraphSharedMemoryTopic(owner.agent.gossipWireIdFor(contextGraphId));
  const subscribers = await eventually(() => owner.agent.gossip.getSubscribers(topic), (peers) => peers.includes(node.agent.peerId));
  expect(subscribers).toContain(node.agent.peerId);
}

/** The record of a sub-graph in the node's own metadata, as a node has it that learned the name from a share. */
export async function recordSubGraph(node: DKGAgent, contextGraphId: string, subGraphName: string): Promise<void> {
  await node.store.insert(generateSubGraphRegistration({
    contextGraphId, subGraphName, createdBy: node.peerId, timestamp: new Date(),
  }));
}

/** The digests of the shares that the node holds in a graph or in one of its sub-graphs. */
export async function shareDigests(node: DKGAgent, contextGraphId: string, subGraphName?: string): Promise<string[]> {
  const result = await node.store.query(`SELECT DISTINCT ?digest WHERE { GRAPH <${
    contextGraphSharedMemoryMetaUri(contextGraphId, subGraphName)}> { ?share <http://dkg.io/ontology/publicQuadsDigest> ?digest } }`);
  return result.type === 'bindings' ? result.bindings.map((row) => String(row['digest']).replace(/^"|"$/g, '')) : [];
}

/** Register the hash of a graph's name on chain from any wallet, without its owner's node. */
export async function registerName(
  chain: ReturnType<typeof sharedChain>, wallet: string, contextGraphId: string, accessPolicy: 0 | 1, participantAgents: string[] = [],
): Promise<string> {
  const { contextGraphId: onChainId } = await chain.viewOf(wallet).createOnChainContextGraph({
    accessPolicy, publishPolicy: 1, nameHash: ethers.id(contextGraphId), participantAgents,
  });
  return onChainId.toString();
}

/** The node learns of a registration from the chain, as it does when it reads the event. */
export function observeRegistration(
  node: DKGAgent, contextGraphId: string, onChainId: string, owner: string, accessPolicy: 0 | 1,
): void {
  node.applyOnChainContextGraphObservation({
    contextGraphId: onChainId, owner, accessPolicy, publishPolicy: 1, nameHash: ethers.id(contextGraphId), observedAtBlock: 5,
  }, { source: 'event' });
}

/** Whatever reaches the node's peer of a graph's shares, as text: over the graph's topic, and sent directly. */
export async function shareTraffic(listener: DKGAgent, sender: DKGAgent, contextGraphId: string): Promise<() => string[]> {
  const received: string[] = [];
  const topic = contextGraphSharedMemoryTopic(sender.gossipWireIdFor(contextGraphId));
  const keep = (data: Uint8Array) => { received.push(new TextDecoder().decode(data)); };
  listener.gossip.subscribe(topic);
  listener.gossip.onMessage(topic, async (_topic, data) => { keep(data); });
  const direct = listener.handleSwmUpdate.bind(listener);
  vi.spyOn(listener, 'handleSwmUpdate').mockImplementation((data, from) => { keep(data); return direct(data, from); });
  const subscribers = await eventually(() => sender.gossip.getSubscribers(topic), (peers) => peers.includes(listener.peerId));
  expect(subscribers).toContain(listener.peerId);
  return () => [...received];
}

/** A node's agent asks to join a private graph, and its owner admits it; ends when the member's node has the graph's metadata. */
export async function admitMember(owner: RuleNode, member: RuleNode, contextGraphId: string): Promise<void> {
  const request = await member.agent.signJoinRequest(contextGraphId, member.address);
  await member.agent.forwardJoinRequest(contextGraphId, request, 'member', owner.agent.peerId);
  await owner.agent.approveJoinRequest(contextGraphId, member.address, owner.address);
  const has = await eventually(() => member.agent.hasConfirmedMetaState(contextGraphId).catch(() => false), Boolean, 30_000);
  expect(has, 'the member has the metadata').toBe(true);
}
