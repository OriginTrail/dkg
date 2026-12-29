// SPDX-License-Identifier: Apache-2.0

/** The records of a member's node with more shares than are read at a time, over the pages that a node answers with. */
import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GOSSIP_ENVELOPE_VERSION, GOSSIP_TYPE_WORKSPACE_PUBLISH, GRAPH_KA_CONTENT_SCOPE_VERSION, TypedEventBus, computeGossipSigningPayload,
  contextGraphDataUri, contextGraphSharedMemoryMetaUri, createOperationContext, encodeGossipEnvelope, encodeWorkspacePublishRequest,
} from '@origintrail-official/dkg-core';
import {
  SharedMemoryHandler, compactShareStatement, parseWorkspacePublicSnapshotNQuads, shareStatementText, workspacePublicQuadsDigest,
  type ShareStatementTerms,
} from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { ProvenShareMethods } from '../src/dkg-agent-proven-shares.js';
import { DURABLE_DATA_SYNC_SESSION_TTL_MS } from '../src/sync/durable-session.js';
import { MemorySyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import { estimateQuadHeapBytes } from '../src/sync/memory-telemetry.js';
import { fetchSyncPages } from '../src/sync/requester/page-fetch.js';
import { MAX_FAILED_CONTENTS, MEMBER_RECORD_MAX_ROWS, takeMemberProvenShares, type MemberProvenSharesInput } from '../src/sync/requester/member-proven-shares.js';
import { composeSyncWorkAdmission } from '../src/sync/work-admission.js';
import { parseAndFilterNQuads } from '../src/sync-verify-worker-impl.js';
import { openLaneStore } from './_helpers/lane-store.js';
import { MemoryWorkspaceSnapshotStore } from './_helpers/memory-workspace-snapshot-store.js';
import { registerTestSyncHandler } from './_helpers/sync-responder.js';

const OWNER = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const AUTHOR = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const MEMBERS = [OWNER.address, AUTHOR.address];
const CG = `${OWNER.address.toLowerCase()}/in-parts`;
const DEPLOYMENT = 'evm:31337/0x00000000000000000000000000000000000000c3';
const TTL_MS = 30 * 24 * 60 * 60_000;
const [MEMBER_PEER, HERE_PEER] = ['12D3KooWMember', '12D3KooWHere'];
const SHARES = 12;

const nameOf = (number: number) => `share-${String(number).padStart(2, '0')}`;

const opened: (() => Promise<unknown>)[] = [];
afterEach(async () => { await Promise.all(opened.splice(0).map((close) => close())); });

async function startNode() {
  const { store, close } = await openLaneStore();
  opened.push(close);
  const snapshots = new MemoryWorkspaceSnapshotStore();
  const handler = new SharedMemoryHandler(store, new TypedEventBus(), {
    publicSnapshotStore: snapshots, deploymentId: () => DEPLOYMENT, publicAccessPolicyOracle: async () => true, localAgentAddresses: () => MEMBERS,
    contextGraphMetaOracle: async () => ({ allowedAgents: MEMBERS }) as never,
  });
  const select = async (query: string): Promise<Record<string, string>[]> => {
    const result = await store.query(query);
    return result.type === 'bindings' ? result.bindings : [];
  };
  return {
    store, snapshots, handler,
    records: async (): Promise<Quad[]> => (await select(`SELECT ?s ?p ?o WHERE { GRAPH <${contextGraphSharedMemoryMetaUri(CG)}> { ?s ?p ?o } }`))
      .map((row) => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph: contextGraphSharedMemoryMetaUri(CG) })),
    shown: async (): Promise<string[]> => (await select('SELECT DISTINCT ?name WHERE { GRAPH ?g { ?s <http://schema.org/name> ?name } FILTER(CONTAINS(STR(?g), "_shared_memory/")) }'))
      .map((row) => row['name']!.replace(/"/g, '')).sort(),
  };
}
type Node = Awaited<ReturnType<typeof startNode>>;

/** Stores one more share at a member's node. */
async function giveShare(member: Node, number: number, named = nameOf): Promise<void> {
  const quads: Quad[] = [{ subject: `urn:report:${number}`, predicate: 'http://schema.org/name', object: `"${named(number)}"`, graph: '' }];
  const terms: ShareStatementTerms = {
    contextGraphId: CG, subGraphName: undefined, kaUal: `did:dkg:evm:31337/${AUTHOR.address.toLowerCase()}/${number}`, assertionVersion: '1',
    publicDigest: workspacePublicQuadsDigest(quads), publicTripleCount: 1, privateTripleCount: 0, timestampMs: Date.now() - 60_000,
    publisherPeerId: MEMBER_PEER, shareOperationId: nameOf(number), accessPolicy: 'public', allowedPeers: [],
  };
  const payload = encodeWorkspacePublishRequest({
    ...terms, manifest: [], agentAddress: AUTHOR.address.toLowerCase(), kaNumber: String(number), contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    assertionVersion: '1', allowedPeers: [], privateMerkleRoot: undefined,
    nquads: new TextEncoder().encode(quads.map((q) => `<${q.subject}> <${q.predicate}> ${q.object} <${contextGraphDataUri(CG)}> .`).join('\n')),
    authorStatement: compactShareStatement(await AUTHOR.signMessage(shareStatementText(DEPLOYMENT, terms))),
  });
  const timestamp = new Date().toISOString();
  const signature = await AUTHOR.signMessage(computeGossipSigningPayload(GOSSIP_TYPE_WORKSPACE_PUBLISH, CG, timestamp, payload));
  expect(await member.handler.handle(encodeGossipEnvelope({
    version: GOSSIP_ENVELOPE_VERSION, type: GOSSIP_TYPE_WORKSPACE_PUBLISH, contextGraphId: CG, agentAddress: AUTHOR.address, timestamp,
    signature: ethers.getBytes(signature), payload,
  }), MEMBER_PEER)).toMatchObject({ applied: true });
}

/** A member's node with shares whose records are listed in the order of their numbers. */
async function memberWith(count: number, named = nameOf): Promise<Node> {
  const member = await startNode();
  for (let number = 1; number <= count; number += 1) await giveShare(member, number, named);
  return member;
}

interface Request { phase: 'meta' | 'snapshot'; offset: number; session?: string; ref?: string }

/** The way to a member's node: its own answers to the requests of the real fetch, in pages of `pageRows`. */
function wireTo(member: Node, pageRows: number) {
  const answers = registerTestSyncHandler(member.store, { sharedMemoryTtlMs: TTL_MS, publicSnapshotStore: member.snapshots });
  const wire = {
    asked: [] as Request[],
    /** Rows that each fetch of records gave back at once. */
    parts: [] as number[],
    /** Runs before a request is answered, and may throw in place of the answer. */
    before: async (_request: Request): Promise<void> => {},
    /** Another session of this node with the member ends the one before it. */
    otherSession: () => answers.invoke({ contextGraphId: CG, offset: 0, limit: 1, includeSharedMemory: true, phase: 'meta', syncSessionId: `swm-meta-${'0'.repeat(32)}` } as never, HERE_PEER),
    fetch: (async (ctx, remotePeerId, contextGraphId, includeSharedMemory, phase, graphUri, deadline, options = {}) => {
      const result = await fetchSyncPages({
        checkpointStore: new MemorySyncCheckpointStore(), ...options, ctx, remotePeerId, contextGraphId, includeSharedMemory, phase, graphUri, deadline,
        syncPageTimeoutMs: 45_000, syncRouterAttempts: 1, syncPageRetryAttempts: 1, syncPageSize: phase === 'meta' ? pageRows : 500, syncDeniedResponse: 'sync-denied',
        debugSyncProgress: false, protocolSync: '/dkg/test/sync',
        buildSyncRequest: async (id, offset, limit, shared, _to, asPhase, snapshotRef, _since, syncSessionId, recovery) => new TextEncoder().encode(
          JSON.stringify({ contextGraphId: id, offset, limit, includeSharedMemory: shared, phase: asPhase, snapshotRef, syncSessionId, recovery })),
        parseAndFilter: async (text, target, id) => {
          if (phase !== 'snapshot') return parseAndFilterNQuads(text, target, id);
          const quads = parseWorkspacePublicSnapshotNQuads(text, options.snapshotRef!);
          return { quads, totalQuads: quads.length };
        },
        send: async (_peer, _protocol, data) => {
          const { phase: asked, offset, syncSessionId, snapshotRef } = JSON.parse(new TextDecoder().decode(data));
          const request: Request = { phase: asked, offset, session: syncSessionId, ref: snapshotRef };
          await wire.before(request);
          wire.asked.push(request);
          return new TextEncoder().encode(await answers.invokeBytes(data, HERE_PEER));
        },
        logWarn: () => {}, logInfo: () => {}, logDebug: () => {},
      });
      if (phase === 'meta') wire.parts.push(result.quads.length);
      return result;
    }) as MemberProvenSharesInput['fetchSyncPages'],
    contents: () => wire.asked.filter(({ phase }) => phase === 'snapshot').length,
  };
  return wire;
}

function ask(here: Node, wire: Pick<ReturnType<typeof wireTo>, 'fetch'>, input: Partial<MemberProvenSharesInput> = {}) {
  return takeMemberProvenShares({
    ctx: createOperationContext('sync'), remotePeerId: MEMBER_PEER, contextGraphId: CG, deploymentId: DEPLOYMENT, members: async () => MEMBERS, ttlMs: TTL_MS,
    includeRootScope: true, createDeadline: () => Date.now() + 120_000, admit: (deadline) => composeSyncWorkAdmission({ deadline }), fetchSyncPages: wire.fetch,
    deleteCheckpoint: () => {}, store: here.store, apply: (terms, statement, quads) => here.handler.applyStatedShare(terms, statement, quads, MEMBER_PEER),
    partHeapBytes: 1, ...input,
  });
}

const all = Array.from({ length: SHARES }, (_, index) => nameOf(index + 1));

describe('a member\'s records that are read in parts', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('bring every share, with never more than one part of the rows at a time', async () => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const rows = (await member.records()).length;
    const wire = wireTo(member, 50);
    expect(await ask(here, wire)).toMatchObject({ takenShares: SHARES, withoutProof: 0, notLookedAt: 0, completed: true, fetchedMetaTriples: rows });
    expect(await here.shown()).toEqual(all);
    expect(Math.max(...wire.parts)).toBeLessThanOrEqual(50);
    expect(new Set(wire.asked.filter(({ phase }) => phase === 'meta').map(({ session }) => session)).size).toBe(1);
    const sorted = (quads: Quad[]) => quads.map((row) => `${row.subject} ${row.predicate} ${row.object}`).sort();
    expect(sorted(await here.records())).toEqual(sorted(await member.records()));
    // Nothing is left of the walk, and nothing is asked for twice.
    const again = wireTo(member, 50);
    expect(await ask(here, again)).toMatchObject({ takenShares: 0, notLookedAt: 0, completed: true });
    expect(again.contents()).toBe(0);
  });

  it.each([3, 7, 11])('bring a share whose record is cut between parts of %i rows', async (pageRows) => {
    const [member, here] = [await memberWith(3), await startNode()];
    const wire = wireTo(member, pageRows);
    expect(await ask(here, wire)).toMatchObject({ takenShares: 3, withoutProof: 0, notLookedAt: 0, completed: true });
    // Each part is shorter than a record.
    expect(wire.parts.length).toBeGreaterThan(3);
    expect(Math.max(...wire.parts)).toBeLessThanOrEqual(pageRows);
    expect(await here.shown()).toEqual(all.slice(0, 3));
  });

  it('bring a share whose head is in the first part and whose record is in the last', async () => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const wire = wireTo(member, 20);
    expect(await ask(here, wire)).toMatchObject({ takenShares: SHARES, completed: true });
    const order = wire.asked.map(({ phase }) => phase);
    // Heads alone bring nothing; then each share is taken before more records are asked for.
    expect(order.slice(0, 3)).toEqual(['meta', 'meta', 'meta']);
    expect(order.indexOf('snapshot')).toBeLessThan(order.lastIndexOf('meta') - 5);
    expect(order.at(-1)).not.toBe('meta');
  });

  it('leave what was taken when the member\'s session is lost, and tell how many were not looked at', async () => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const wire = wireTo(member, 50);
    wire.before = async ({ phase }) => { if (phase === 'meta' && wire.contents() > 0) await wire.otherSession(); };
    const first = await ask(here, wire);
    expect(first.takenShares).toBeGreaterThan(0);
    expect(first).toMatchObject({ completed: false, notLookedAt: SHARES - first.takenShares, error: expect.stringMatching(/superseded|expired/) });
    expect(first).not.toHaveProperty('place');
    expect(await here.shown()).toEqual(all.slice(0, first.takenShares));

    const next = wireTo(member, 50);
    expect(await ask(here, next)).toMatchObject({ takenShares: SHARES - first.takenShares, notLookedAt: 0, completed: true });
    expect(next.contents()).toBe(SHARES - first.takenShares);
    expect(await here.shown()).toEqual(all);
  });

  it('are read further by each call when the time doesn\'t suffice for all', async () => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const wire = wireTo(member, 20);
    wire.before = async ({ phase }) => { if (phase === 'meta') vi.setSystemTime(Date.now() + 25_000); };
    let place: MemberProvenSharesInput['place'];
    const left: number[] = [];
    for (let calls = 0; calls < 6 && (calls === 0 || place); calls += 1) {
      const from = wire.asked.length;
      const result = await ask(here, wire, { place });
      expect(wire.asked[from]!.offset > 0).toBe(place !== undefined);
      left.push(result.notLookedAt);
      expect(result.completed).toBe(result.place === undefined);
      place = result.place;
    }
    expect(await here.shown()).toEqual(all);
    expect(left.length).toBeGreaterThan(2);
    expect(left.at(-1)).toBe(0);
    expect(left).toEqual([...left].sort((a, b) => b - a));
    const offsets = wire.asked.filter(({ phase }) => phase === 'meta').map(({ offset }) => offset);
    expect(new Set(offsets).size).toBe(offsets.length);
  });

  it('are read no further than the limit of rows in one call', async () => {
    const head = (await (await memberWith(1)).records()).find((row) => row.subject.endsWith('#dkg-swm-head'))!;
    const fetched = vi.fn(async (...[, , , , , , , options]: Parameters<MemberProvenSharesInput['fetchSyncPages']>) => {
      options?.shouldStopAfterPage?.({ resumedFromOffset: 0, nextOffset: 0, acceptedQuads: 0, acceptedHeapBytesEstimate: 1, pageQuads: [] });
      const quads = Array.from({ length: MEMBER_RECORD_MAX_ROWS }, () => head);
      return { quads, bytesReceived: 0, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: 'k', completed: false, timedOut: false } as never;
    });
    const result = await ask(await startNode(), { fetch: fetched });
    expect(result).toMatchObject({ takenShares: 0, completed: false, place: { offset: MEMBER_RECORD_MAX_ROWS } });
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it('are read from the first one again when the session is over by the time of the next call', async () => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const wire = wireTo(member, 50);
    const late = { admit: (deadline: number) => composeSyncWorkAdmission({ deadline: wire.contents() > 3 ? 0 : deadline }) };
    const { place, takenShares, notLookedAt } = await ask(here, wire, late);
    expect([takenShares, notLookedAt]).toEqual([4, SHARES - 4]);
    vi.setSystemTime(Date.now() + DURABLE_DATA_SYNC_SESSION_TTL_MS + 1_000);
    const next = wireTo(member, 50);
    expect(await ask(here, next, { place })).toMatchObject({ takenShares: SHARES - 4, notLookedAt: 0, completed: true });
    expect(next.asked.find(({ phase }) => phase === 'meta')!.offset).toBe(0);
    expect(await here.shown()).toEqual(all);
  });

  it('are read from the first one again when the member fails twice at one place', async () => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const wire = wireTo(member, 50);
    let broken: string | undefined;
    wire.before = async ({ phase, session }) => {
      if (phase !== 'meta') return;
      if (wire.contents() > 0) broken ??= session;
      if (session === broken) throw new Error('the records changed');
    };
    const first = await ask(here, wire);
    expect(first).toMatchObject({ completed: false, error: expect.stringContaining('the records changed'), place: { failed: true } });
    expect(first.takenShares).toBeGreaterThan(0);
    const second = await ask(here, wire, { place: first.place });
    expect(second).toMatchObject({ takenShares: SHARES - first.takenShares, notLookedAt: 0, completed: true });
    expect(await here.shown()).toEqual(all);
  });

  it('go on after the contents that the member doesn\'t give', async () => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const refs = all.slice(0, MAX_FAILED_CONTENTS).map((name, index) => workspacePublicQuadsDigest([
      { subject: `urn:report:${index + 1}`, predicate: 'http://schema.org/name', object: `"${name}"`, graph: '' }]));
    for (const ref of refs) expect(member.snapshots.snapshots.delete(ref)).toBe(true);
    const wire = wireTo(member, 1_000);
    const first = await ask(here, wire);
    expect(first).toMatchObject({ takenShares: 0, completed: false, notLookedAt: SHARES - MAX_FAILED_CONTENTS });
    expect(wire.contents()).toBe(MAX_FAILED_CONTENTS);
    // The walk reaches its end, and still tells that some were missed.
    const second = await ask(here, wire, { place: first.place });
    expect(second).toMatchObject({ takenShares: SHARES - MAX_FAILED_CONTENTS, completed: false, notLookedAt: 0 });
    expect(second).not.toHaveProperty('place');
    expect(await here.shown()).toEqual(all.slice(MAX_FAILED_CONTENTS));
  });

  it('are gone on with by the node\'s next call for the same peer and graph', async () => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const wire = wireTo(member, 5_000);
    let contents = 0;
    const node = {
      chain: { deploymentId: DEPLOYMENT }, config: {}, store: here.store, syncCheckpoints: new MemorySyncCheckpointStore(),
      node: {}, log: { info: vi.fn(), warn: vi.fn() }, askMembersOf: async () => ({}), membersWithThisNode: async () => MEMBERS, getCgMeta: async () => ({ revokedAgents: [], allowedPeers: [] }), rfc64LegacySwmGossipAllowedForContextGraph: () => true,
      getOrCreateSharedMemoryHandler: () => here.handler, runContextGraphSyncWithBackpressure: async (...[, , , , work]: [unknown, unknown, unknown, unknown, () => Promise<unknown>]) => work(),
      fetchSyncPages: (async (...args) => {
        if (args[4] === 'snapshot' && (contents += 1) <= MAX_FAILED_CONTENTS) throw new Error('no answer');
        return wire.fetch(...args);
      }) as MemberProvenSharesInput['fetchSyncPages'],
    };
    const take = (graph = CG) => ProvenShareMethods.prototype.takeProvenSharesOf.call(node as never, graph, MEMBER_PEER);
    const first = await take();
    expect(first).toMatchObject({ takenShares: 0, completed: false, notLookedAt: SHARES - MAX_FAILED_CONTENTS, error: 'no answer' });
    expect(first).not.toHaveProperty('place');
    const records = () => wire.asked.filter(({ phase }) => phase === 'meta').length;
    const before = records();
    expect(await take()).toMatchObject({ takenShares: SHARES - MAX_FAILED_CONTENTS, notLookedAt: 0, completed: false });
    expect(records()).toBe(before);
    expect(await take()).toMatchObject({ takenShares: MAX_FAILED_CONTENTS, notLookedAt: 0, completed: true });
    expect(await here.shown()).toEqual(all);
  });
});

/** A node with the members' lists of its own, and the calls of one that asks the member by `wire`. */
function nodeBy(here: Node, wire: Pick<ReturnType<typeof wireTo>, 'fetch'>) {
  const node = {
    revision: 1, localAgents: new Map([[AUTHOR.address, {}]]), chain: { deploymentId: DEPLOYMENT }, config: {}, store: here.store, node: {},
    syncCheckpoints: new MemorySyncCheckpointStore(), log: { info: vi.fn(), warn: vi.fn() }, contextGraphMetaProjection: { readContextGraphAuthorityFactsRevision: () => node.revision },
    getMemberRecoveryGate: async () => MEMBERS, resolveApprovedPrivateReplicaSwmAllowedPeersOverride: async () => undefined,
    askMembersOf: ProvenShareMethods.prototype.askMembersOf, membersWithThisNode: ProvenShareMethods.prototype.membersWithThisNode,
    getCgMeta: async () => ({ revokedAgents: [], allowedAgents: MEMBERS }), rfc64LegacySwmGossipAllowedForContextGraph: () => true, getOrCreateSharedMemoryHandler: () => here.handler,
    runContextGraphSyncWithBackpressure: async (...[, , , , work]: [unknown, unknown, unknown, unknown, () => Promise<unknown>]) => work(), fetchSyncPages: wire.fetch,
  };
  return { node, take: () => ProvenShareMethods.prototype.takeProvenSharesOf.call(node as never, CG, MEMBER_PEER) };
}

describe('the contents of a member\'s shares', () => {
  const size = (number: number, name: string) => estimateQuadHeapBytes({ subject: `urn:report:${number}`, predicate: 'http://schema.org/name', object: `"${name}"`, graph: '' });
  const named = (number: number) => (number === 2 ? 'a much longer name' : nameOf(number));

  it('are refused above the bound of bytes, and the call goes on with the next share', async () => {
    const [member, here] = [await memberWith(3, named), await startNode()];
    const contentHeapBytes = size(2, named(2)) - 1;
    expect(await ask(here, wireTo(member, 50), { contentHeapBytes })).toMatchObject({ takenShares: 2, notLookedAt: 0, completed: false, error: expect.stringContaining('heap-bytes') });
    expect(await here.shown()).toEqual([nameOf(1), nameOf(3)]);
    expect((await here.records()).filter(({ object }) => object === `"${nameOf(2)}"`)).toEqual([]);
    // At the bound it is taken.
    expect(await ask(here, wireTo(member, 50), { contentHeapBytes: contentHeapBytes + 1 })).toMatchObject({ takenShares: 1, completed: true });
    expect(await here.shown()).toEqual([named(2), nameOf(1), nameOf(3)]);
  });

  it('are bounded at 256 MiB each', async () => {
    const [wire, bounds] = [wireTo(await memberWith(2), 50), [] as unknown[]];
    const fetch: typeof wire.fetch = (...args) => {
      if (args[4] === 'snapshot') bounds.push(args[7]?.maxAcceptedHeapBytesEstimate);
      return wire.fetch(...args);
    };
    expect(await ask(await startNode(), { fetch })).toMatchObject({ takenShares: 2, completed: true });
    expect(bounds).toEqual([256 * 1024 * 1024, 256 * 1024 * 1024]);
  });
});

describe('a call without a budget for further rounds', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.stubEnv('DKG_PRIVATE_SWM_RECOVERY_BUDGET_MS', '0');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('ends after two minutes with a slow member, and the next one goes on', async () => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const wire = wireTo(member, 5_000);
    wire.before = async ({ phase }) => { if (phase === 'snapshot') vi.setSystemTime(Date.now() + 25_000); };
    const { take } = nodeBy(here, wire);
    let [taken, calls] = [0, 0];
    for (let completed = false; !completed && calls < SHARES; calls += 1) {
      const startedAt = Date.now();
      const result = await take();
      expect(result.takenShares).toBeGreaterThan(0);
      // The request that is on its way when the time ends is the last one.
      expect(Date.now() - startedAt).toBeLessThanOrEqual(120_000 + 25_000);
      taken += result.takenShares;
      ({ completed } = result);
    }
    expect(calls).toBeGreaterThan(1);
    expect(taken).toBe(SHARES);
    expect(await here.shown()).toEqual(all);
  });

  it('comes to the other shares when the content of one takes all of its time', async () => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const wire = wireTo(member, 5_000);
    let slow: string | undefined;
    wire.before = async ({ phase, ref }) => {
      if (phase !== 'snapshot') return;
      slow ??= ref;
      if (ref !== slow) return;
      vi.setSystemTime(Date.now() + 130_000);
      throw new Error('no answer');
    };
    const { take } = nodeBy(here, wire);
    expect(await take()).toMatchObject({ takenShares: 0, completed: false });
    expect(await take()).toMatchObject({ takenShares: SHARES - 1, notLookedAt: 0, completed: false });
    slow = '';
    expect(await take()).toMatchObject({ takenShares: 1, notLookedAt: 0, completed: true });
    expect(await here.shown()).toEqual(all);
  });

  it('comes to the member\'s new shares when the contents of two take all of its time each time', async () => {
    const [member, here] = [await memberWith(5), await startNode()];
    const wire = wireTo(member, 5_000);
    const slow = new Set<string>();
    wire.before = async ({ phase, ref }) => {
      if (phase !== 'snapshot') return;
      if (slow.size < 2) slow.add(ref!);
      if (!slow.has(ref!)) return;
      vi.setSystemTime(Date.now() + 130_000);
      throw new Error('no answer');
    };
    const { take } = nodeBy(here, wire);
    expect(await take()).toMatchObject({ takenShares: 0, completed: false });
    await giveShare(member, 6);
    // Each of the two is asked for twice before the records are read anew.
    for (let calls = 0; calls < 5; calls += 1) expect(await take()).toMatchObject({ completed: false });
    expect(wire.asked.filter(({ phase, offset }) => phase === 'meta' && offset === 0)).toHaveLength(2);
    for (let calls = 0; calls < 2; calls += 1) await take();
    expect(await here.shown()).toEqual([3, 4, 5, 6].map(nameOf));
  });
});

describe('a failure of this node in the middle of a call', () => {
  const CAUSE = 'the store is closed';
  const BY_LIST = 'the members of the context graph can\'t be told now';
  const BY_STORE = 'this node can\'t tell now which of the shares are here';

  /** Throws once, at the first call for which `when` holds. */
  const once = <Args extends unknown[], T>(when: () => boolean, then: (...args: Args) => Promise<T>) => {
    let done = false;
    return async (...args: Args): Promise<T> => {
      if (done || !when()) return then(...args);
      done = true;
      throw new Error(CAUSE);
    };
  };

  it.each(['getMemberRecoveryGate', 'membersWithThisNode'] as const)('leaves what was taken and the place when %s throws', async (name) => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const wire = wireTo(member, 5_000);
    const { node, take } = nodeBy(here, wire);
    // A change of the graph's settings lets the list be asked for anew.
    wire.before = async () => { if (wire.contents() === 4) node.revision = 2; };
    node[name] = once(() => wire.contents() > 4, (node[name] as (...args: unknown[]) => Promise<never>).bind(node)) as never;
    expect(await take()).toMatchObject({ takenShares: 4, notLookedAt: SHARES - 4, completed: false, error: BY_LIST });
    expect(await here.shown()).toEqual(all.slice(0, 4));
    expect(node.log.warn.mock.calls.map(([, message]) => message)).toEqual([expect.stringContaining(CAUSE)]);
    const records = () => wire.asked.filter(({ phase }) => phase === 'meta').length;
    const before = records();
    expect(await take()).toMatchObject({ takenShares: SHARES - 4, notLookedAt: 0, completed: true });
    expect(records()).toBe(before);
    expect(await here.shown()).toEqual(all);
  });

  it.each(['is an error', 'is nothing'])('leaves no part out when the answer about the members at its start %s', async (answer) => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const [wire, onStopped] = [wireTo(member, 50), vi.fn()];
    const members = once(() => wire.contents() > 0, async (): Promise<string[] | undefined> => MEMBERS);
    const atStart = () => (answer === 'is an error' ? members() : members().catch(() => undefined));
    const first = await ask(here, wire, { members: async (startOfPart) => (startOfPart ? atStart() : MEMBERS), onStopped });
    expect(first.takenShares).toBeGreaterThan(0);
    expect(first).toMatchObject({ notLookedAt: SHARES - first.takenShares, completed: false, error: BY_LIST });
    expect(onStopped.mock.calls).toEqual(answer === 'is an error' ? [[new Error(CAUSE)]] : []);
    expect(await ask(here, wire, { place: first.place })).toMatchObject({ takenShares: SHARES - first.takenShares, notLookedAt: 0, completed: true });
    const offsets = wire.asked.filter(({ phase }) => phase === 'meta').map(({ offset }) => offset);
    expect(new Set(offsets).size).toBe(offsets.length);
    expect(await here.shown()).toEqual(all);
  });

  it('leaves what was taken and the place when the look-up for the next shares throws', async () => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const wire = wireTo(member, 50);
    const store = { query: once(() => wire.contents() > 0, here.store.query.bind(here.store)) } as never;
    const first = await ask(here, wire, { store });
    expect(first.takenShares).toBeGreaterThan(0);
    expect(first).toMatchObject({ notLookedAt: SHARES - first.takenShares, completed: false, error: BY_STORE });
    expect(await here.shown()).toEqual(all.slice(0, first.takenShares));
    expect(await ask(here, wire, { place: first.place, store })).toMatchObject({ takenShares: SHARES - first.takenShares, notLookedAt: 0, completed: true });
    expect(wire.contents()).toBe(SHARES);
    expect(await here.shown()).toEqual(all);
  });

  it('leaves what was taken and the place when the look-up for the shares that were put off throws', async () => {
    const [member, here] = [await memberWith(SHARES), await startNode()];
    const wire = wireTo(member, 5_000);
    const store = { query: once(() => wire.contents() === SHARES, here.store.query.bind(here.store)) } as never;
    const apply: MemberProvenSharesInput['apply'] = async (terms, statement, quads) => (terms.shareOperationId === nameOf(2)
      ? { applied: false, retryable: true, reason: 'a publish is open' } : here.handler.applyStatedShare(terms, statement, quads, MEMBER_PEER));
    const first = await ask(here, wire, { store, apply, pause: async () => {} });
    expect(first).toMatchObject({ takenShares: SHARES - 1, notLookedAt: 0, completed: false, error: BY_STORE });
    expect(await ask(here, wire, { place: first.place, store })).toMatchObject({ takenShares: 1, notLookedAt: 0, completed: true });
    // Only the share that was put off is asked for again.
    expect(wire.contents()).toBe(SHARES + 1);
    expect(await here.shown()).toEqual(all);
  });
});
