// SPDX-License-Identifier: Apache-2.0

/**
 * A member who is removed from a private context graph and invited again, with
 * real agents over libp2p on 127.0.0.1 and one in-memory chain. Every node of
 * the graph counts the member again, and keeps doing so.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { contextGraphDataGraphUri, contextGraphMetaGraphUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { DKGAgent, type ContextGraphMembershipStore, type ContextGraphSubscriptionRecord } from '../src/index.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';

interface Internals {
  readonly store: TripleStore;
  insertSyncedQuadsAndInvalidateListCache(quads: Quad[], options?: { fromPeerId?: string }): Promise<void>;
}

const agents = new Set<DKGAgent>();
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled([...agents].map((agent) => agent.stop()));
  agents.clear();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}, 60_000);

/** One chain, seen by each node through an adapter that signs with that node's own wallet. */
function sharedChain() {
  const first = new MockChainAdapter('mock:31337', ethers.Wallet.createRandom().address);
  return (signer: string): MockChainAdapter => Object.assign(
    new MockChainAdapter('mock:31337', signer), { contextGraphs: Reflect.get(first, 'contextGraphs') },
  );
}

type MembershipRow = Parameters<ContextGraphMembershipStore['upsert']>[0];
/** What outlives a node's process: its wallet, its data directory and the two tables the daemon keeps for it. */
interface Kept {
  readonly wallet: ethers.HDNodeWallet;
  readonly dataDir: string;
  readonly members: Map<string, MembershipRow>;
  readonly subscriptions: Map<string, ContextGraphSubscriptionRecord>;
}

async function startNode(name: string, chain: ReturnType<typeof sharedChain>, before?: { readonly kept: Kept }) {
  let kept = before?.kept;
  if (kept === undefined) {
    kept = {
      wallet: ethers.Wallet.createRandom(), dataDir: await mkdtemp(join(tmpdir(), 'dkg-readmission-')), members: new Map(), subscriptions: new Map(),
    };
    dirs.push(kept.dataDir);
  }
  const { wallet, dataDir, members, subscriptions } = kept;
  const memberKey = (...parts: readonly string[]) => parts.join('\n').toLowerCase();
  const agent = await DKGAgent.create({
    name, dataDir, chainAdapter: chain(wallet.address), bootstrapPeers: [], listenHost: '127.0.0.1', listenPort: 0, skills: [],
    kaNumberAllocator: makeTestKaNumberAllocator(),
    chainConfig: { rpcUrl: 'http://127.0.0.1:0', hubAddress: ethers.ZeroAddress, operationalKeys: [wallet.privateKey] },
    contextGraphMembershipStore: {
      loadAll: async () => [...members.values()],
      upsert: async (row) => { members.set(memberKey(row.contextGraphId, row.principalType, row.principalId), { ...row }); },
      delete: async (...key) => { members.delete(memberKey(...key)); },
    },
    contextGraphSubscriptionStore: {
      loadAll: async () => [...subscriptions.values()],
      save: async (row) => { subscriptions.set(row.id, { ...row }); },
      delete: async (id) => { subscriptions.delete(id); },
    },
  });
  agents.add(agent);
  await agent.start();
  return { agent, kept, address: agent.getDefaultAgentAddress()!, internals: agent as unknown as Internals };
}
type Node = Awaited<ReturnType<typeof startNode>>;

async function stopNode(node: Node): Promise<void> {
  await node.agent.stop();
  agents.delete(node.agent);
}

async function connect(from: Node, to: Node): Promise<void> {
  await from.agent.connectTo(to.agent.multiaddrs.find((address) => address.includes('/tcp/') && !address.includes('/p2p-circuit'))!);
  await vi.waitFor(async () => {
    expect((await from.agent.node.libp2p.peerStore.get(to.agent.node.libp2p.peerId)).protocols.length).toBeGreaterThan(0);
  }, { timeout: 20_000, interval: 100 });
}

/** The member asks to join by hand, and the curator approves. */
async function joinGraph(member: Node, curator: Node, contextGraphId: string): Promise<void> {
  const request = await member.agent.signJoinRequest(contextGraphId);
  await member.agent.forwardJoinRequest(contextGraphId, request, 'member', curator.agent.peerId);
  await curator.agent.approveJoinRequest(contextGraphId, member.address, curator.address);
  await vi.waitFor(async () => expect(await member.agent.hasConfirmedMetaState(contextGraphId)).toBe(true), { timeout: 30_000, interval: 200 });
}

/** The rows of the graph's root that say something about removed members. */
async function removalRowsOf(node: Node, contextGraphId: string): Promise<Quad[]> {
  const [subject, graph] = [contextGraphDataGraphUri(contextGraphId), contextGraphMetaGraphUri(contextGraphId)];
  const result = await node.internals.store.query(`SELECT ?p ?o WHERE { GRAPH <${graph}> { <${subject}> ?p ?o } }`);
  return (result.type === 'bindings' ? result.bindings : [])
    .filter((row) => /#revokedAgent(At)?>?$/u.test(row['p']!))
    .map((row) => ({ subject, predicate: row['p']!, object: row['o']!, graph }));
}

/** A new activity record: a row that every node passes on to the graph's members, and that says nothing about them. */
const newRow = (contextGraphId: string): Quad => ({
  subject: `did:dkg:activity:${randomUUID()}`, predicate: 'https://schema.org/comment', object: '"new"', graph: contextGraphMetaGraphUri(contextGraphId),
});

async function holds(node: Node, { subject, graph }: Quad): Promise<boolean> {
  const result = await node.internals.store.query(`ASK { GRAPH <${graph}> { <${subject}> ?p ?o } }`);
  return result.type === 'boolean' && result.value;
}

/**
 * Whether `by` counts the member: on its own list, and when the member's node asks it for the graph. The answer is
 * a row that only `by` holds until then, or a refusal. A sync that was under way already may bring neither.
 */
async function counts(by: Node, member: Node, contextGraphId: string): Promise<{ listed: boolean; served: boolean; denied: boolean }> {
  const listed = (await by.agent.getContextGraphAllowedAgents(contextGraphId))
    .some((address) => address.toLowerCase() === member.address.toLowerCase());
  const row = newRow(contextGraphId);
  await by.internals.store.insert([row]);
  let [served, denied] = [false, false];
  for (let round = 0; round < 3 && !served && !denied; round += 1) {
    const t0 = performance.now();
    const answer = await member.agent.syncFromPeer(by.agent.peerId, [contextGraphId], undefined, () => { denied = true; });
    served = await holds(member, row);
    process.stderr.write(`LOOK ${new Date().toISOString().slice(14, 23)} counts by ${by.agent.peerId.slice(-5)} round ${round}: answer ${JSON.stringify(answer)} served ${served} denied ${denied} ${Math.round(performance.now() - t0)} ms\n`);
  }
  return { listed, served, denied };
}

const MEMBER = { listed: true, served: true, denied: false };
const REMOVED = { listed: false, served: false, denied: true };

it('LOOK loop', async () => {
  const chain = sharedChain();
  const [curator, returning] = [await startNode('Curator', chain), await startNode('Returning', chain)];
  const id = `${curator.address.toLowerCase()}/again`;
  await curator.agent.createContextGraph({ id, name: 'Again', accessPolicy: 1, callerAgentAddress: curator.address });
  await connect(returning, curator);
  await joinGraph(returning, curator, id);
  let slow = 0;
  const who = curator.internals.store as any;
  for (const name of ['query', 'insert', 'update', 'delete', 'deleteByPattern', 'replaceGraph']) {
    if (typeof who[name] !== 'function') continue;
    const real = who[name].bind(who); who[name] = async (...args: unknown[]) => { if (slow) await new Promise((r) => { setTimeout(r, slow); }); return real(...args); };
  }
  for (const pace of [...Array(16).fill(0), ...Array(8).fill(20), ...Array(4).fill(60)]) {
    slow = 0;
    await curator.agent.removeAgentFromContextGraph(id, returning.address, curator.address);
    await new Promise((r) => { setTimeout(r, 1_500); });
    slow = pace;
    await curator.agent.inviteAgentToContextGraph(id, returning.address, curator.address);
    const from = performance.now(), asks: string[] = [];
    for (let ask = 0; ask < 40; ask += 1) {
      const row = newRow(id); await curator.internals.store.insert([row]);
      let denied = false; const at = Math.round(performance.now() - from);
      await returning.agent.syncFromPeer(curator.agent.peerId, [id], undefined, () => { denied = true; });
      const served = await holds(returning, row); asks.push(`${at}:${served ? 'served' : denied ? 'REFUSED' : 'nothing'}`);
      if (served) break;
    }
    process.stderr.write(`LOOK again pace ${pace} ${asks.length > 8 ? asks.slice(0, 4).join(' ') + ' … ' + asks.slice(-2).join(' ') : asks.join(' ')}\n`);
    await new Promise((r) => { setTimeout(r, 1_000); });
  }
}, 400_000);
