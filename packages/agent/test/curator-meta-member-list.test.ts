// SPDX-License-Identifier: Apache-2.0

/**
 * A node takes a graph's member list only from the graph's curator (#3421).
 *
 * A refresh from a peer the caller did not tie to the curator (the RFC-64
 * metadata bootstrap, a Core's hosted copy) installs the definition; the
 * member list it serves fills an empty one, and one the node holds stays as it
 * is, on both ways a store replaces the projection. A snapshot from a node tied
 * to the curator it names, and the curator refresh, replace the member list as
 * before. Each case checks the whole resulting projection.
 */
import {
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  DKG_ONTOLOGY,
  type ContextGraphIdV1,
  type EvmAddressV1,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import { ChangelogStore, OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { hasActiveApprovedMemberDelegation } from '../src/context-graph-member-proof.js';
import { resolveApprovedMemberAcceptanceDecision } from '../src/internal/context-graph-authority/approved-member-acceptance.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  runCuratorMetaRefreshFromPeer,
  type CuratorMetaRefreshOptions,
} from '../src/curator-meta-refresh.js';
import {
  isMemberListQuad,
  memberListOf,
  hasLocalMemberList,
  snapshotNamesCurator,
  withoutMemberList,
} from '../src/curator-meta-member-list.js';
import { signedDelegationQuads, TEST_DEPLOYMENT } from './_helpers/signed-delegation.js';

const OWNER = new ethers.Wallet(`0x${'81'.repeat(32)}`).address.toLowerCase() as EvmAddressV1;
const HELD_MEMBER = new ethers.Wallet(`0x${'82'.repeat(32)}`).address.toLowerCase();
const SERVED_MEMBER = new ethers.Wallet(`0x${'83'.repeat(32)}`).address.toLowerCase();
const REVOKED = new ethers.Wallet(`0x${'84'.repeat(32)}`).address.toLowerCase();
const SERVING_PEER_ID = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const HELD_PEER_ID = '12D3KooWPvHB21rJUKQuPb7sZDCyveJmtsL3PryNN3y99n6hqRNh';
const contextGraphId = `${OWNER}/member-list` as ContextGraphIdV1;
const metaGraph = contextGraphMetaGraphUri(contextGraphId);
const root = contextGraphDataGraphUri(contextGraphId);

const literal = (value: string) => JSON.stringify(value);
const rootRow = (predicate: string, object: string): Quad => ({ subject: root, predicate, object, graph: metaGraph });

function delegationRows(agent: string, peerId: string): Quad[] {
  const subject = `did:dkg:agent-delegation:${contextGraphId}:${agent}`;
  return [
    { subject, predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT, object: literal(agent), graph: metaGraph },
    { subject, predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, object: literal(peerId), graph: metaGraph },
  ];
}

function definition(curator?: string): Quad[] {
  return [
    rootRow(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH),
    rootRow(DKG_ONTOLOGY.DKG_ACCESS_POLICY, literal('public')),
    ...(curator === undefined ? [] : [rootRow(DKG_ONTOLOGY.DKG_CURATOR, `did:dkg:agent:${curator}`)]),
  ];
}

/** The definition the node holds: told apart from the served one by its name. */
const HELD_DEFINITION: readonly Quad[] = Object.freeze([
  ...definition(OWNER),
  rootRow(DKG_ONTOLOGY.SCHEMA_NAME, literal('Held')),
]);

/** A member list the node took from the curator, with a revocation of its own. */
const HELD_MEMBER_LIST: readonly Quad[] = Object.freeze([
  rootRow(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, literal(HELD_MEMBER)),
  rootRow(DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT, literal(HELD_MEMBER)),
  rootRow(DKG_ONTOLOGY.DKG_ALLOWED_PEER, literal(HELD_PEER_ID)),
  rootRow(DKG_ONTOLOGY.DKG_REVOKED_AGENT, literal(REVOKED)),
  ...delegationRows(HELD_MEMBER, HELD_PEER_ID),
]);

/** The definition a peer serves, named apart from the held one. */
function servedDefinition(curator?: string): Quad[] {
  return [...definition(curator), rootRow(DKG_ONTOLOGY.SCHEMA_NAME, literal('Served'))];
}

/** What a peer serves: its definition with a member list of its own, which revokes the held member. */
function served(curator?: string): Quad[] {
  return [
    ...servedDefinition(curator),
    rootRow(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, literal(SERVED_MEMBER)),
    rootRow(DKG_ONTOLOGY.DKG_REVOKED_AGENT, literal(HELD_MEMBER)),
    ...delegationRows(SERVED_MEMBER, SERVING_PEER_ID),
  ];
}

/** The node's own revocation, which every replacement keeps. */
const LOCAL_REVOCATION = rootRow(DKG_ONTOLOGY.DKG_REVOKED_AGENT, literal(REVOKED));

const RELAYED: CuratorMetaRefreshOptions = Object.freeze({
  force: true,
  requirePublicDefinition: true,
  ignoreRegistrationBinding: true,
  expectedCuratorAddress: OWNER,
});

const stores: OxigraphStore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

async function holding(rows: readonly Quad[]): Promise<OxigraphStore> {
  const store = new OxigraphStore();
  stores.push(store);
  await store.insert([...rows]);
  return store;
}

type ReplacementPath = 'subject replacement' | 'staged update';

/** The store as the refresh sees it: without subject replacement it stages and swaps in one update. */
function asSeenThrough(store: OxigraphStore, path: ReplacementPath): TripleStore {
  if (path === 'subject replacement') return store;
  return new Proxy(store, {
    get(target, property) {
      if (property === 'replaceSubject') return undefined;
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** A node that asks one peer, `SERVING_PEER_ID`, for the graph's metadata and gets `snapshot`. */
function refreshAgent(store: TripleStore, snapshot: readonly Quad[]) {
  return {
    chain: { deploymentId: TEST_DEPLOYMENT },
    metaRefreshTimestamps: new Map<string, number>(),
    runContextGraphSyncWithBackpressure: async <T>(
      _ctx: OperationContext,
      _contextGraphId: string,
      _lane: 'durable',
      _label: string,
      work: () => Promise<T>,
    ): Promise<T> => work(),
    peerId: 'local-peer',
    node: { libp2p: { getConnections: () => [{ remotePeer: { toString: () => SERVING_PEER_ID } }] } },
    discovery: {},
    fetchSyncPages: async () => ({
      quads: [...snapshot],
      checkpointKey: 'member-list-checkpoint',
      resumedFromOffset: 0,
      completed: true,
    }),
    store,
    oversizeTombstoneLog: { record: () => undefined },
    invalidateListContextGraphsCache: () => undefined,
    contextGraphMetaProjection: { markDirty: () => undefined },
    subscribedContextGraphs: new Map([[contextGraphId, {}]]),
    syncCheckpoints: new Map<string, number>(),
    log: { warn: vi.fn(), info: vi.fn() },
  };
}

async function metaRows(store: TripleStore): Promise<Quad[]> {
  const result = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${metaGraph}> { ?s ?p ?o } }`);
  if (result.type !== 'bindings') throw new Error('expected _meta bindings');
  return result.bindings.map((row) => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph: metaGraph }));
}

it('refreshes IRI references and literal descriptions naming reserved graphs through an enabled changelog and records the mutation', async () => {
  const raw = await holding([...HELD_DEFINITION, ...HELD_MEMBER_LIST]);
  const store = new ChangelogStore(raw);
  const description = rootRow('https://schema.org/description', literal('See <urn:dkg:changelog> and <urn:dkg:graph-sync-index>; "quoted" 日本語'));
  const link = rootRow('https://schema.org/relatedLink', 'urn:dkg:changelog');
  const agent = refreshAgent(store, [...served(OWNER), description, link]);
  await expect(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, RELAYED)).resolves.toBe(true);
  const rows = await metaRows(raw);
  expect(rows).toContainEqual(description);
  expect(rows).toContainEqual(link);
  expect(await store.headSeq()).toBeGreaterThan(0);
  await expect(store.update('INSERT DATA { GRAPH <urn:dkg:changelog> { <urn:s> <urn:p> "bad" } }')).rejects.toThrow(/reserved/i);
});

const key = (quad: Quad) => `${quad.subject} ${quad.predicate} ${quad.object}`;
const keysOf = (rows: readonly Quad[]) => [...new Set(rows.map(key))].sort();
const projectionOf = async (store: TripleStore) => keysOf(await metaRows(store));

it.each(['"42"^^<integer>', '"42"^^<https://example.org/%zz>'])(
  'rejects a public snapshot with invalid datatype %s before mutation', async object => {
    const raw = await holding([...HELD_DEFINITION, ...HELD_MEMBER_LIST]);
    const before = await projectionOf(raw);
    const store = new ChangelogStore(raw);
    const update = vi.spyOn(raw, 'update');
    const replace = vi.spyOn(store, 'replaceSubjectProjection');
    const agent = refreshAgent(store, [...served(OWNER), rootRow('urn:extension', object)]);
    await expect(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, RELAYED)).resolves.toBe(false);
    expect(replace).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(await projectionOf(raw)).toEqual(before);
    expect(await store.headSeq()).toBe(0);
  },
);

describe.each(['subject replacement', 'staged update'] as const)('a node\'s member list through the %s', (path) => {
  it.each([DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT, DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT])('replaces timestamp-only remnants (%s) with a usable delegation', async predicate => {
    const subject = `did:dkg:agent-delegation:${contextGraphId}:${SERVED_MEMBER}`;
    const remnant = { subject, predicate, object: literal('1'), graph: metaGraph };
    const store = await holding([...HELD_DEFINITION, ...HELD_MEMBER_LIST, remnant]);
    const snapshot = [...served(OWNER), { subject, predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT,
      object: literal('2'), graph: metaGraph }];
    const agent = refreshAgent(asSeenThrough(store, path), snapshot);
    expect(await runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID,
      { ...RELAYED, acceptMemberList: true })).toBe(true);
    const installed = await metaRows(store);
    expect(keysOf(installed)).toEqual(keysOf([...snapshot, LOCAL_REVOCATION]));
    expect(hasActiveApprovedMemberDelegation(contextGraphId, installed,
      { approvedAgentAddress: SERVED_MEMBER, expectedDelegateePeerId: SERVING_PEER_ID })).toBe(true);
  });

  it('installs a signed delegation only with its member\'s signature', async () => {
    const [member, other] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
    const signed = await signedDelegationQuads(contextGraphId, member, { peerId: SERVING_PEER_ID });
    const [, notSigned] = await signedDelegationQuads(contextGraphId, other, { peerId: HELD_PEER_ID, storedFor: member.address });
    const store = await holding([...HELD_DEFINITION, ...HELD_MEMBER_LIST, ...signed, notSigned!]);
    const agent = refreshAgent(asSeenThrough(store, path), [...served(OWNER), ...signed, notSigned!]);

    expect(await runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, { ...RELAYED, acceptMemberList: true })).toBe(true);

    expect(await projectionOf(store)).toEqual(keysOf([...served(OWNER), ...signed, LOCAL_REVOCATION]));
  });

  it.each([false, true])('isolates a public-only caller from a private definition (force=%s)', async force => {
    const store = await holding([]);
    const snapshot = [
      ...servedDefinition(OWNER).map(q => q.predicate === DKG_ONTOLOGY.DKG_ACCESS_POLICY ? { ...q, object: literal('private') } : q),
      rootRow(DKG_ONTOLOGY.DKG_CREATOR, `did:dkg:agent:${OWNER}`),
    ];
    const agent = refreshAgent(asSeenThrough(store, path), snapshot);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const fetch = agent.fetchSyncPages;
    let calls = 0;
    agent.fetchSyncPages = async () => { if (++calls === 1) await held; return fetch(); };
    const permissive = { ...RELAYED, force, requirePublicDefinition: false };
    const requests = [runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, permissive)];
    try {
      await vi.waitFor(() => expect(calls).toBe(1));
      if (force) requests.push(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, permissive));
      for (let i = 0; i < 2; i++) requests.push(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID,
        { ...permissive, requirePublicDefinition: true }));
      release();
      expect(await Promise.all(requests)).toEqual(force ? [true, true, false, false] : [true, false, false]);
      expect(calls).toBe(force ? 3 : 2);
      expect(await projectionOf(store)).toEqual(keysOf(snapshot));
    } finally { release(); await Promise.allSettled(requests); }
  });

  it('revalidates distinct live acceptances with equal proofs while sharing followers of the same acceptance', async () => {
    const store = await holding([...HELD_DEFINITION, ...HELD_MEMBER_LIST]);
    const snapshot = [...served(OWNER), {
      subject: `did:dkg:agent-delegation:${contextGraphId}:${SERVED_MEMBER}`,
      predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT,
      object: literal(String(Date.now() - 60_000)), graph: metaGraph,
    }];
    const agent = refreshAgent(asSeenThrough(store, path), snapshot);
    const proof = { approvedAgentAddress: SERVED_MEMBER, expectedDelegateePeerId: SERVING_PEER_ID };
    let secondHolds = true;
    const firstAuthority = vi.fn(async () => ({ kind: 'plaintext' as const }));
    const secondAuthority = vi.fn(async () => secondHolds ? { kind: 'plaintext' as const }
      : { kind: 'private-roster' as const, participantAgents: [SERVED_MEMBER] });
    const first = await resolveApprovedMemberAcceptanceDecision(proof, firstAuthority);
    const second = await resolveApprovedMemberAcceptanceDecision(proof, secondAuthority);
    expect(first.proof).toEqual(second.proof);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const fetch = agent.fetchSyncPages;
    let calls = 0;
    agent.fetchSyncPages = async () => { if (++calls === 1) await held; return fetch(); };
    const requests = [runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, RELAYED)];
    try {
      await vi.waitFor(() => expect(calls).toBe(1));
      for (const approvedMember of [first, first, second, second]) {
        requests.push(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID,
          { ...RELAYED, acceptMemberList: true, approvedMember }));
      }
      secondHolds = false;
      release();
      expect(await Promise.all(requests)).toEqual([true, true, true, false, false]);
      expect(calls).toBe(3);
      expect(firstAuthority.mock.calls.length).toBeGreaterThan(1);
      expect(secondAuthority).toHaveBeenCalledTimes(2);
      expect(await projectionOf(store)).toEqual(keysOf([...snapshot, LOCAL_REVOCATION]));
    } finally { release(); await Promise.allSettled(requests); }
  });

  it.each([false, true])('does not share a definition-only queued refresh with an owner-tied member update (force=%s)', async force => {
    const store = await holding([...HELD_DEFINITION, ...HELD_MEMBER_LIST]);
    const agent = refreshAgent(asSeenThrough(store, path), served(OWNER));
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const fetch = agent.fetchSyncPages;
    let calls = 0;
    agent.fetchSyncPages = async () => { if (++calls === 1) await held; return fetch(); };
    const initial = runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, RELAYED);
    const requests = [initial];
    try {
      await vi.waitFor(() => expect(calls).toBe(1));
      requests.push(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, RELAYED));
      requests.push(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID,
        { ...RELAYED, force, acceptMemberList: true }));
      // Identical callers still share the one pending authoritative refresh.
      requests.push(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID,
        { ...RELAYED, force, acceptMemberList: true }));
      release();
      expect(await Promise.all(requests)).toEqual([true, true, true, true]);
      expect(calls).toBe(3);
      expect(await projectionOf(store)).toEqual(keysOf([...served(OWNER), LOCAL_REVOCATION]));
    } finally { release(); await Promise.allSettled(requests); }
  });

  it.each([
    { expectedCuratorAddress: SERVED_MEMBER },
    { memberProof: { approvedAgentAddress: SERVED_MEMBER, expectedDelegateePeerId: SERVING_PEER_ID } },
  ])('runs the queued caller\'s own authority validation: %j', async validation => {
    const store = await holding([...HELD_DEFINITION, ...HELD_MEMBER_LIST]);
    const agent = refreshAgent(asSeenThrough(store, path), served(OWNER));
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const fetch = agent.fetchSyncPages;
    let calls = 0;
    agent.fetchSyncPages = async () => { if (++calls === 1) await held; return fetch(); };
    const requests = [runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, RELAYED)];
    try {
      await vi.waitFor(() => expect(calls).toBe(1));
      requests.push(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, RELAYED));
      requests.push(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, { ...RELAYED, ...validation }));
      release();
      expect(await Promise.all(requests)).toEqual([true, true, false]);
      expect(calls).toBe(3);
      expect(await projectionOf(store)).toEqual(keysOf([...servedDefinition(OWNER), ...HELD_MEMBER_LIST]));
    } finally { release(); await Promise.allSettled(requests); }
  });

  it('stays as it is when a peer the caller did not tie to the curator serves the definition', async () => {
    const store = await holding([...HELD_DEFINITION, ...HELD_MEMBER_LIST]);
    const agent = refreshAgent(asSeenThrough(store, path), served(OWNER));

    await expect(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, RELAYED)).resolves.toBe(true);

    expect(await projectionOf(store)).toEqual(keysOf([...servedDefinition(OWNER), ...HELD_MEMBER_LIST]));
  });

  it('is filled from the served snapshot while the node holds none', async () => {
    const store = await holding([]);
    const agent = refreshAgent(asSeenThrough(store, path), served(OWNER));

    await expect(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, RELAYED)).resolves.toBe(true);

    expect(await projectionOf(store)).toEqual(keysOf(served(OWNER)));
  });

  it('is replaced by the member list of a node tied to the curator its snapshot names', async () => {
    const store = await holding(HELD_MEMBER_LIST);
    const agent = refreshAgent(asSeenThrough(store, path), served(OWNER));

    await expect(runCuratorMetaRefreshFromPeer(
      agent,
      contextGraphId,
      SERVING_PEER_ID,
      { ...RELAYED, acceptMemberList: true },
    )).resolves.toBe(true);

    expect(await projectionOf(store)).toEqual(keysOf([...served(OWNER), LOCAL_REVOCATION]));
  });

  it('stays as it is when the tied node\'s snapshot names no curator', async () => {
    const store = await holding([...HELD_DEFINITION, ...HELD_MEMBER_LIST]);
    const agent = refreshAgent(asSeenThrough(store, path), served());

    await expect(runCuratorMetaRefreshFromPeer(
      agent,
      contextGraphId,
      SERVING_PEER_ID,
      { ...RELAYED, acceptMemberList: true },
    )).resolves.toBe(true);

    expect(await projectionOf(store)).toEqual(keysOf([...servedDefinition(), ...HELD_MEMBER_LIST]));
  });

  it('takes a removed member back from the curator\'s list, and not from a relayed one', async () => {
    const at = Date.now() - 1_000;
    const readmissionOf = (member: string) => rootRow('https://dkg.network/ontology#readmittedAgentAt', literal(`${member} ${at + 1}`));
    const readmission = readmissionOf(REVOKED);
    const list = [...servedDefinition(OWNER), rootRow(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, literal(REVOKED))];
    const removal = [LOCAL_REVOCATION, rootRow('https://dkg.network/ontology#revokedAgentAt', literal(`${REVOKED} ${at}`))];
    const memberList = [...HELD_MEMBER_LIST, ...removal, readmissionOf(HELD_MEMBER)];
    const holdsList = await holding(memberList);
    await runCuratorMetaRefreshFromPeer(refreshAgent(asSeenThrough(holdsList, path), [...list, readmission]), contextGraphId, SERVING_PEER_ID, RELAYED);
    expect(await projectionOf(holdsList)).toEqual(keysOf([...servedDefinition(OWNER), ...memberList]));

    const store = await holding(removal);
    const agent = refreshAgent(asSeenThrough(store, path), [...list, readmission]);

    await expect(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, RELAYED)).resolves.toBe(true);
    expect(await projectionOf(store)).toEqual(keysOf([...list, ...removal]));

    await expect(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, { force: true })).resolves.toBe(true);
    expect(await projectionOf(store)).toEqual(keysOf([...list, readmission]));
  });

  it('is replaced by the curator refresh, as before', async () => {
    const store = await holding(HELD_MEMBER_LIST);
    const agent = refreshAgent(asSeenThrough(store, path), served(OWNER));

    await expect(runCuratorMetaRefreshFromPeer(agent, contextGraphId, SERVING_PEER_ID, { force: true }))
      .resolves.toBe(true);

    expect(await projectionOf(store)).toEqual(keysOf([...served(OWNER), LOCAL_REVOCATION]));
  });
});

describe('the member list rows of a graph', () => {
  it('are the allowlist, participants, allowed peers, revocations and delegations', () => {
    expect(withoutMemberList(contextGraphId, served(OWNER))).toEqual(servedDefinition(OWNER));
    expect(memberListOf(contextGraphId, served(OWNER))).toHaveLength(4);
    expect(HELD_MEMBER_LIST.every((quad) => isMemberListQuad(contextGraphId, quad))).toBe(true);
    expect(HELD_DEFINITION.some((quad) => isMemberListQuad(contextGraphId, quad))).toBe(false);
    // Another graph's delegations are not this graph's member list.
    const other = delegationRows(SERVED_MEMBER, SERVING_PEER_ID)
      .map((quad) => ({ ...quad, subject: quad.subject.replace('/member-list:', '/other:') }));
    expect(other.some((quad) => isMemberListQuad(contextGraphId, quad))).toBe(false);
  });

  it('count from a snapshot only when it names the curator', () => {
    expect(snapshotNamesCurator(contextGraphId, served(OWNER), ethers.getAddress(OWNER))).toBe(true);
    expect(snapshotNamesCurator(contextGraphId, served(SERVED_MEMBER), OWNER)).toBe(false);
    expect(snapshotNamesCurator(contextGraphId, served(), OWNER)).toBe(false);
  });

  it('uses an existence check and ignores a lone local revocation', async () => {
    const store = await holding([...HELD_DEFINITION, LOCAL_REVOCATION]);
    const query = vi.spyOn(store, 'query');
    expect(await hasLocalMemberList(store, metaGraph, root)).toBe(false);
    expect(query.mock.calls[0][0].trim()).toMatch(/^ASK\b/);
    await store.insert([...HELD_MEMBER_LIST]);
    expect(await hasLocalMemberList(store, metaGraph, root)).toBe(true);
  });

  it.each([{ type: 'bindings', bindings: [] }, { type: 'boolean', value: 'false' }])(
    'rejects an unexpected member-list response before choosing a replacement', async response => {
      const store = { query: async () => response } as unknown as TripleStore;
      await expect(hasLocalMemberList(store, metaGraph, root)).rejects.toThrow('boolean member-list result');
    },
  );
});
