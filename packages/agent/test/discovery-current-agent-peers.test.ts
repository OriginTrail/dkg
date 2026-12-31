// SPDX-License-Identifier: Apache-2.0

/**
 * The peers to try for a wallet: newest `dkg:lastSeen` first, without stale
 * ones (`DiscoveryClient.findCurrentAgentPeerIds`), against the real store and
 * query engine.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { AGENT_LAST_SEEN_CLOCK_SKEW_MS } from '../src/agent-peer-discovery.js';
import { AGENT_DATED_PEER_PREDICATE, storeAgentProfileQuads } from '../src/agent-profile-updates.js';
import { AGENT_PROFILE_STALE_THRESHOLD_MS } from '../src/dkg-agent-constants.js';
import { DiscoveryClient } from '../src/discovery.js';
import { AGENT_REGISTRY_GRAPH, buildAgentProfile } from '../src/profile.js';

const WALLET = '0x00000000000000000000000000000000000000ab';
const DKG = 'https://dkg.network/ontology#';
const NOW = Date.parse('2026-10-30T12:00:00.000Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const HOUR = 60 * 60_000;

/**
 * A wallet's profile under a subject of its own, so that its peer and its
 * `dkg:lastSeen` stay paired, as the rows of a legacy subject do beside the
 * canonical one.
 */
function peerProfile(peerId: string, lastSeen: string | undefined): Quad[] {
  const { quads, rootEntity } = buildAgentProfile({ peerId, name: peerId, skills: [], lastSeen: lastSeen ?? ago(0) });
  return [
    ...quads.filter((quad) => lastSeen !== undefined || quad.predicate !== `${DKG}lastSeen`),
    { subject: rootEntity, predicate: `${DKG}agentAddress`, object: `"${WALLET}"`, graph: AGENT_REGISTRY_GRAPH },
  ];
}

describe('the peers to try for a wallet', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => { await Promise.all(stores.splice(0).map((store) => store.close())); });

  async function fixture(quads: Quad[]) {
    const store = new OxigraphStore();
    stores.push(store);
    await store.insert(quads);
    const discovery = new DiscoveryClient(new DKGQueryEngine(store));
    return { store, discovery };
  }

  it('resolve a wallet with both stale and live peers to the live one first', async () => {
    const { discovery } = await fixture([
      ...peerProfile('peer-a-stale', ago(AGENT_PROFILE_STALE_THRESHOLD_MS + HOUR)),
      ...peerProfile('peer-b-older', ago(6 * HOUR)),
      ...peerProfile('peer-z-live', ago(60_000)),
    ]);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW }))
      .resolves.toEqual(['peer-z-live', 'peer-b-older']);
  });

  it('and all wallets of a peer, for the way back', async () => {
    const other = '0x00000000000000000000000000000000000000cd';
    const { discovery } = await fixture([
      ...peerProfile('peer-a', ago(HOUR)), ...peerProfile('peer-b', ago(HOUR)),
      ...buildAgentProfile({ peerId: 'peer-a', name: 'second', skills: [], agentAddress: other, lastSeen: ago(HOUR) }).quads,
    ]);
    expect((await discovery.findAgentAddressesByPeerId('peer-a')).sort()).toEqual([WALLET, other]);
    await expect(discovery.findAgentAddressesByPeerId('peer-b')).resolves.toEqual([WALLET]);
    await expect(discovery.findAgentAddressesByPeerId('peer-c" ; ?p ?o')).resolves.toEqual([]);
  });

  it('do not resolve a wallet with only stale peers', async () => {
    const { discovery } = await fixture([
      ...peerProfile('peer-a', ago(AGENT_PROFILE_STALE_THRESHOLD_MS + 1)),
      ...peerProfile('peer-b', ago(3 * AGENT_PROFILE_STALE_THRESHOLD_MS)),
    ]);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW })).resolves.toEqual([]);
  });

  it('count a peer at the bound as current, and take a bound from the caller', async () => {
    const { discovery } = await fixture(peerProfile('peer-a', ago(AGENT_PROFILE_STALE_THRESHOLD_MS)));
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW })).resolves.toEqual(['peer-a']);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW, staleAfterMs: HOUR })).resolves.toEqual([]);
  });

  it('are not ordered by peer id: the newest comes first wherever its id sorts', async () => {
    const { discovery } = await fixture([
      ...peerProfile('peer-1', ago(3 * HOUR)),
      ...peerProfile('peer-2', ago(2 * HOUR)),
      ...peerProfile('peer-3', ago(4 * HOUR)),
      ...peerProfile('peer-9', ago(HOUR)),
    ]);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 2, nowMs: NOW })).resolves.toEqual(['peer-9', 'peer-2']);
  });

  it('keep a stale peer the caller knows to be alive, in its place by date', async () => {
    const { discovery } = await fixture([
      ...peerProfile('peer-a-stale-alive', ago(AGENT_PROFILE_STALE_THRESHOLD_MS + HOUR)),
      ...peerProfile('peer-b-stale', ago(AGENT_PROFILE_STALE_THRESHOLD_MS + 2 * HOUR)),
      ...peerProfile('peer-c-live', ago(HOUR)),
    ]);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, {
      limit: 8, nowMs: NOW, isLive: (peerId) => peerId === 'peer-a-stale-alive',
    })).resolves.toEqual(['peer-c-live', 'peer-a-stale-alive']);
  });

  it('keep an undated profile, after the dated ones: it says nothing about its age', async () => {
    const { discovery } = await fixture([
      ...peerProfile('peer-a-undated', undefined),
      ...peerProfile('peer-b-dated', ago(HOUR)),
      ...peerProfile('peer-c-undated', undefined),
    ]);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW }))
      .resolves.toEqual(['peer-b-dated', 'peer-a-undated', 'peer-c-undated']);
  });

  it('treat a lastSeen beyond the clock allowance as no date, behind any dated peer', async () => {
    const farAhead = new Date(NOW + AGENT_LAST_SEEN_CLOCK_SKEW_MS + 1).toISOString();
    const { discovery } = await fixture([
      ...peerProfile('peer-a-ahead', farAhead),
      ...peerProfile('peer-b-dated', ago(HOUR)),
    ]);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW }))
      .resolves.toEqual(['peer-b-dated', 'peer-a-ahead']);
  });

  it('keeps fresh legacy evidence when another subject dates the same peer as stale', async () => {
    const canonical = buildAgentProfile({
      peerId: 'peer-a', name: 'first', skills: [], agentAddress: WALLET, lastSeen: ago(30_000),
    }).quads;
    const { discovery } = await fixture([
      ...canonical,
      { subject: canonical[0]!.subject, predicate: AGENT_DATED_PEER_PREDICATE,
        object: `"peer-a ${ago(5 * HOUR)}"`, graph: AGENT_REGISTRY_GRAPH },
      ...peerProfile('peer-a', ago(HOUR)),
      ...peerProfile('peer-b', ago(60_000)),
    ]);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW, staleAfterMs: 2 * HOUR }))
      .resolves.toEqual(['peer-b', 'peer-a']);
  });

  it('take a peer listed under two subjects at its newest date', async () => {
    const { discovery } = await fixture([
      ...peerProfile('peer-b', ago(2 * HOUR)),
      ...peerProfile('peer-a', ago(3 * HOUR)),
      ...buildAgentProfile({ peerId: 'peer-a', name: 'again', skills: [], agentAddress: WALLET, lastSeen: ago(HOUR) }).quads,
    ]);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW })).resolves.toEqual(['peer-a', 'peer-b']);
  });

  it('find a wallet whatever the case of the stored or asked-for address', async () => {
    const mixed = '0xABCDEF00000000000000000000000000000000AB';
    const { discovery } = await fixture(buildAgentProfile({
      peerId: 'peer-a', name: 'a', skills: [], agentAddress: mixed, lastSeen: ago(HOUR),
    }).quads);
    await expect(discovery.findCurrentAgentPeerIds(mixed.toLowerCase(), { limit: 8, nowMs: NOW })).resolves.toEqual(['peer-a']);
    await expect(discovery.findCurrentAgentPeerIds(mixed, { limit: 8, nowMs: NOW })).resolves.toEqual(['peer-a']);
  });

  it('find an address that is not an EVM wallet as written', async () => {
    const { discovery, store } = await fixture([]);
    await store.insert(peerProfile('peer-a', ago(HOUR)).map((quad) => (
      quad.predicate === `${DKG}agentAddress` ? { ...quad, object: '"agent-handle"' } : quad
    )));
    await expect(discovery.findCurrentAgentPeerIds('agent-handle', { limit: 8, nowMs: NOW })).resolves.toEqual(['peer-a']);
  });

  it('are empty for a wallet nobody lists, and use the clock when no time is given', async () => {
    const { discovery } = await fixture(peerProfile('peer-a', new Date().toISOString()));
    await expect(discovery.findCurrentAgentPeerIds('0x00000000000000000000000000000000000000cd', { limit: 8 })).resolves.toEqual([]);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8 })).resolves.toEqual(['peer-a']);
  });

  it('skip a row without a peer id', async () => {
    const { discovery } = await fixture([]);
    const engine = {
      query: async (sparql: string) => (sparql.includes('datedPeer')
        ? { bindings: [{}] }
        : { bindings: [{ lastSeen: `"${ago(HOUR)}"` }, { peerId: '"peer-a"' }] }),
    };
    const stubbed = new DiscoveryClient(engine as unknown as DKGQueryEngine);
    await expect(stubbed.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW })).resolves.toEqual(['peer-a']);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW })).resolves.toEqual([]);
  });

  it('stop at an aborted signal', async () => {
    const { discovery } = await fixture(peerProfile('peer-a', ago(HOUR)));
    const controller = new AbortController();
    controller.abort(new Error('caller stopped'));
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW, signal: controller.signal }))
      .rejects.toThrow();
  });

  it('put the peer of a new run first after an update of a stored union, and leave the dead ones out by age', async () => {
    const union = [
      ...buildAgentProfile({ peerId: 'peer-a-dead', name: 'a', skills: [], agentAddress: WALLET, lastSeen: ago(6 * HOUR) }).quads,
      ...buildAgentProfile({ peerId: 'peer-b-dead', name: 'a', skills: [], agentAddress: WALLET, lastSeen: ago(5 * HOUR) }).quads,
    ];
    const { store, discovery } = await fixture(union);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW }))
      .resolves.toEqual(['peer-a-dead', 'peer-b-dead']);
    await storeAgentProfileQuads(
      store,
      buildAgentProfile({ peerId: 'peer-z-live', name: 'a', skills: [], agentAddress: WALLET, lastSeen: ago(60_000) }).quads,
      async (quads) => { await store.insert(quads); return quads; },
      { nowMs: NOW },
    );
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW }))
      .resolves.toEqual(['peer-z-live', 'peer-a-dead', 'peer-b-dead']);
    const dayLater = NOW + AGENT_PROFILE_STALE_THRESHOLD_MS - 2 * HOUR;
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: dayLater }))
      .resolves.toEqual(['peer-z-live']);
  });

  it('go by the newest date a peer has, in whatever order the store returns them', async () => {
    const engine = {
      query: async (sparql: string) => (sparql.includes('datedPeer')
        ? { bindings: [{ datedPeer: `"peer-a ${ago(60_000)}"` }, { datedPeer: `"peer-a ${ago(3 * HOUR)}"` }] }
        : { bindings: [{ peerId: '"peer-a"', lastSeen: `"${ago(5 * HOUR)}"` }] }),
    };
    const stubbed = new DiscoveryClient(engine as unknown as DKGQueryEngine);
    await expect(stubbed.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW, staleAfterMs: 2 * HOUR })).resolves.toEqual(['peer-a']);
  });

  it('take a peer\'s own date over its profile\'s lastSeen, whichever the store holds', async () => {
    const quads = buildAgentProfile({ peerId: 'peer-old', name: 'a', skills: [], agentAddress: WALLET, lastSeen: ago(HOUR) }).quads;
    const subject = quads[0]!.subject;
    const { discovery } = await fixture([
      ...quads,
      ...buildAgentProfile({ peerId: 'peer-live', name: 'a', skills: [], agentAddress: WALLET, lastSeen: ago(HOUR) }).quads,
      { subject, predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-old ${ago(3 * HOUR)}"`, graph: AGENT_REGISTRY_GRAPH },
      { subject, predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-live ${ago(60_000)}"`, graph: AGENT_REGISTRY_GRAPH },
      { subject, predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-live ${ago(2 * HOUR)}"`, graph: AGENT_REGISTRY_GRAPH },
      { subject, predicate: AGENT_DATED_PEER_PREDICATE, object: '"peer-live not-a-date"', graph: AGENT_REGISTRY_GRAPH },
    ]);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW })).resolves.toEqual(['peer-live', 'peer-old']);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW, staleAfterMs: 2 * HOUR })).resolves.toEqual(['peer-live']);
  });
});
