// SPDX-License-Identifier: Apache-2.0

/**
 * The peers to try for a wallet: newest `dkg:lastSeen` first, without stale
 * ones (`DiscoveryClient.findCurrentAgentPeerIds`), against the real store and
 * query engine.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, MemoryLayer } from '@origintrail-official/dkg-core';
import { AGENT_LAST_SEEN_CLOCK_SKEW_MS, MAX_AGENT_PEER_PAGE_SIZE } from '../src/agent-peer-discovery.js';
import { AGENT_DATED_PEER_PREDICATE, storeAgentProfileQuads } from '../src/agent-profile-updates.js';
import { AGENT_PROFILE_STALE_THRESHOLD_MS } from '../src/dkg-agent-constants.js';
import { DiscoveryClient } from '../src/discovery.js';
import { AGENT_REGISTRY_CONTEXT_GRAPH, AGENT_REGISTRY_GRAPH, buildAgentProfile } from '../src/profile.js';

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
    const engine = new DKGQueryEngine(store);
    const discovery = new DiscoveryClient(engine);
    return { store, engine, discovery };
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

  it('keeps the oldest current peer when duplicate subjects span a full page', async () => {
    const rows = Array.from({ length: 1_024 }, (_, i) => peerProfile(`peer-${i}`, ago(i * 1_000))).flat();
    const { discovery } = await fixture([
      ...rows,
      ...buildAgentProfile({ peerId: 'peer-0', name: 'alias', skills: [], agentAddress: WALLET, lastSeen: ago(1) }).quads,
    ]);
    const peers = await discovery.findCurrentAgentPeerIds(WALLET, { limit: 1_024, nowMs: NOW });
    expect(peers).toHaveLength(1_024);
    expect(peers.at(-1)).toBe('peer-1023');
    expect(peers.filter(peer => peer === 'peer-0')).toHaveLength(1);
  });

  it('finds the matching stale date after more than a page of unrelated dates', async () => {
    const profile = peerProfile('target', ago(0));
    const dates = Array.from({ length: 1_024 }, (_, i) => `other-${i}`);
    const { discovery } = await fixture([
      ...profile,
      ...[...dates, 'target'].map(peer => ({
        subject: profile[0]!.subject, predicate: AGENT_DATED_PEER_PREDICATE,
        object: `"${peer} ${ago(4 * HOUR)}"`, graph: AGENT_REGISTRY_GRAPH,
      })),
    ]);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW, staleAfterMs: HOUR })).toEqual([]);
  });

  it('counts a peer once even with a window of distinct alias dates in either order', async () => {
    const profile = peerProfile('alias', ago(0)).filter(q =>
      ['type', 'peerId', 'agentAddress', 'lastSeen'].includes(q.predicate.split('#').at(-1)!));
    const aliases = Array.from({ length: 4096 }, (_, i) => {
      const subject = `urn:alias:${i}`;
      return [
        ...profile.map(q => ({ ...q, subject })),
        { subject, predicate: AGENT_DATED_PEER_PREDICATE, graph: AGENT_REGISTRY_GRAPH,
          object: `"alias ${ago(3 * HOUR + i)}"` },
      ];
    }).flat();
    const rows = [...aliases, ...peerProfile('live', ago(60_000))];
    for (const order of [rows, [...rows].reverse()]) {
      const { discovery } = await fixture(order);
      expect(await discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW, staleAfterMs: HOUR })).toEqual(['live']);
      expect(await discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW })).toEqual(['live', 'alias']);
    }
  }, 30_000);

  it('keeps the stale date if a profile is deleted immediately after the registry read', async () => {
    const quads = peerProfile('removed', ago(0));
    quads.push({ subject: quads[0]!.subject, predicate: AGENT_DATED_PEER_PREDICATE,
      object: `"removed ${ago(3 * HOUR)}"`, graph: AGENT_REGISTRY_GRAPH });
    const { store } = await fixture(quads);
    const engine = new DKGQueryEngine(store);
    const query = engine.query.bind(engine);
    const read = vi.spyOn(engine, 'query').mockImplementationOnce(async (...args) => {
      const result = await query(...args);
      await store.delete(quads);
      return result;
    });
    expect(await new DiscoveryClient(engine).findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW, staleAfterMs: HOUR }))
      .toEqual([]);
    expect(read).toHaveBeenCalledOnce();
  });

  it('keeps fresh legacy evidence when another subject dates the same peer as stale', async () => {
    const { quads: canonical, rootEntity } = buildAgentProfile({
      peerId: 'peer-a', name: 'first', skills: [], agentAddress: WALLET, lastSeen: ago(30_000),
    });
    const { discovery } = await fixture([
      ...canonical,
      { subject: rootEntity, predicate: AGENT_DATED_PEER_PREDICATE,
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
    expect((await discovery.findAgentPeerPageByAddress(mixed.toLowerCase(), { limit: 8 })).peerIds).toEqual(['peer-a']);
    await expect(discovery.findCurrentAgentPeerIds(mixed.toLowerCase(), { limit: 8, nowMs: NOW })).resolves.toEqual(['peer-a']);
    await expect(discovery.findCurrentAgentPeerIds(mixed, { limit: 8, nowMs: NOW })).resolves.toEqual(['peer-a']);
  });

  it('find an address that is not an EVM wallet as written', async () => {
    const { discovery, store } = await fixture([]);
    await store.insert(peerProfile('peer-a', ago(HOUR)).map((quad) => (
      quad.predicate === `${DKG}agentAddress` ? { ...quad, object: '"agent-handle"' } : quad
    )));
    expect((await discovery.findAgentPeerPageByAddress('agent-handle', { limit: 8 })).peerIds).toEqual(['peer-a']);
    expect((await discovery.findAgentPeerPageByAddress('Agent-handle', { limit: 8 })).peerIds).toEqual([]);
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
      query: async () => ({ bindings: [{ legacy: encodeURIComponent(ago(HOUR)) }, { peerId: '"peer-a"', legacy: '""' }] }),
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

  it('keeps legacy dates local to the profile copy that still lists the peer', async () => {
    const graph = knowledgeAssetLayerGraphUri(AGENT_REGISTRY_CONTEXT_GRAPH, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(`did:dkg:base:8453/${WALLET}/41`, 1));
    const root = peerProfile('peer-z', ago(60_000));
    const subject = root[0]!.subject;
    const history = peerProfile('peer-a', ago(3 * HOUR)).map(q => ({ ...q, graph, subject }));
    const { discovery, store } = await fixture([...root, ...history]);
    const options = { limit: 2, nowMs: NOW, staleAfterMs: HOUR };
    expect(await discovery.findCurrentAgentPeerIds(WALLET, options)).toEqual(['peer-z']);
    await store.insert([{ subject, graph: AGENT_REGISTRY_GRAPH,
      predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-a ${ago(1_000)}"` }]);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, options)).toEqual(['peer-a', 'peer-z']);
  });

  it('honors inherited limits and pre-aborted signals before querying', async () => {
    const { discovery, engine } = await fixture([...peerProfile('a', ago(1)), ...peerProfile('b', ago(2))]);
    const read = vi.spyOn(engine, 'query');
    const controller = new AbortController();
    class Options {
      get nowMs() { return NOW; }
      get limit() { return 1; }
      get signal() { return controller.signal; }
    }
    expect(await discovery.findCurrentAgentPeerIds(WALLET, new Options())).toEqual(['a']);
    controller.abort(new Error('cancelled'));
    await expect(discovery.findCurrentAgentPeerIds(WALLET, new Options())).rejects.toThrow('cancelled');
    expect(read).toHaveBeenCalledOnce();
  });

  it('counts explicit and legacy values together across copies and suppresses overflow', async () => {
    const graph = knowledgeAssetLayerGraphUri(AGENT_REGISTRY_CONTEXT_GRAPH, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(`did:dkg:base:8453/${WALLET}/41`, 1));
    const root = peerProfile('a', undefined);
    const subject = root[0]!.subject;
    const seen = (i: number) => ({ graph, subject, predicate: `${DKG}lastSeen`, object: `"${ago(i)}"` });
    const { discovery, store, engine } = await fixture([...root, ...root.map(q => ({ ...q, graph })),
      ...Array.from({ length: 512 }, (_, i) => [
        { graph: AGENT_REGISTRY_GRAPH, subject, predicate: AGENT_DATED_PEER_PREDICATE, object: `"a ${ago(i)}"` },
        seen(i),
      ]).flat()]);
    const read = vi.spyOn(engine, 'query');
    const lookup = () => discovery.findCurrentAgentPeerIds(WALLET, { limit: 1, nowMs: NOW });
    expect(await lookup()).toEqual(['a']);
    const { dates, legacy } = (await read.mock.results[0]!.value).bindings[0];
    expect(dates.split('|')).toHaveLength(512);
    expect(legacy.split('|')).toHaveLength(512);
    await store.insert([seen(512)]);
    await expect(lookup()).rejects.toThrow(/evidence.*budget/);
    expect((await read.mock.results[1]!.value).bindings[0]).toMatchObject({ overflow: '"over"', dates: '""', legacy: '""' });
  });

  it('ignores peers and dates from another wallet but admits an unaddressed copy', async () => {
    const vm = (n: number) => knowledgeAssetLayerGraphUri(AGENT_REGISTRY_CONTEXT_GRAPH, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(`did:dkg:base:8453/${WALLET}/${n}`, 1));
    const root = peerProfile('peer-a', ago(6 * HOUR));
    const subject = root[0]!.subject;
    const other = WALLET.slice(0, -2) + 'cd';
    const graph = vm(41);
    const { discovery, store } = await fixture([...root,
      ...peerProfile('peer-a', ago(60_000)).map(q => q.predicate === `${DKG}agentAddress`
        ? { ...q, graph, object: `"${other}"` } : { ...q, graph }),
      { subject, graph, predicate: `${DKG}peerId`, object: '"peer-b"' },
    ]);
    const options = { limit: 3, nowMs: NOW, staleAfterMs: HOUR };
    expect(await discovery.findCurrentAgentPeerIds(WALLET, options)).toEqual([]);
    expect(await discovery.findCurrentAgentPeerIds(other, options)).toEqual(['peer-a', 'peer-b']);
    await store.insert([{ subject, graph, predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-a ${ago(1)}"` }]);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, options)).toEqual([]);
    const foreign = knowledgeAssetLayerGraphUri(AGENT_REGISTRY_CONTEXT_GRAPH, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(`did:dkg:base:8453/${other}/43`, 1));
    await store.insert([
      ...peerProfile('peer-a', ago(60_000)).filter(q => q.predicate !== `${DKG}agentAddress`).map(q => ({ ...q, graph: foreign })),
      { subject, graph: foreign, predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-a ${ago(1)}"` },
    ]);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, options)).toEqual([]);
    expect(await discovery.findCurrentAgentPeerIds(other, options)).toContain('peer-a');
    await store.insert(peerProfile('peer-a', ago(60_000))
      .filter(q => q.predicate !== `${DKG}agentAddress`).map(q => ({ ...q, graph: vm(42) })));
    expect(await discovery.findCurrentAgentPeerIds(WALLET, options)).toEqual(['peer-a']);
  });

  it('applies a subject date across registry and VM copies', async () => {
    const graph = knowledgeAssetLayerGraphUri(AGENT_REGISTRY_CONTEXT_GRAPH, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(`did:dkg:base:8453/${WALLET}/41`, 1));
    const root = peerProfile('peer-a', ago(3 * HOUR));
    const copy = peerProfile('peer-a', ago(60_000)).map(q => ({ ...q, graph }));
    const { discovery, store } = await fixture([...root, ...copy]);
    const options = { limit: 1, nowMs: NOW, staleAfterMs: HOUR };
    expect(await discovery.findCurrentAgentPeerIds(WALLET, options)).toEqual(['peer-a']);
    await store.insert([{ subject: root[0]!.subject, graph: AGENT_REGISTRY_GRAPH,
      predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-a ${ago(3 * HOUR)}"` }]);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, options)).toEqual([]);
  });

  it('returns each timestamp once without multiplying the date lists', async () => {
    const root = peerProfile('peer-a', undefined);
    const base = { subject: root[0]!.subject, graph: AGENT_REGISTRY_GRAPH };
    const { store } = await fixture([...root, ...Array.from({ length: 8 }, (_, i) => [
      { ...base, predicate: `${DKG}lastSeen`, object: `"${ago(i)}"` },
      { ...base, predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-a ${ago(3 * HOUR + i)}"` },
    ]).flat()]);
    const engine = new DKGQueryEngine(store);
    const read = vi.spyOn(engine, 'query');
    expect(await new DiscoveryClient(engine).findCurrentAgentPeerIds(WALLET, { limit: 1, nowMs: NOW, staleAfterMs: HOUR }))
      .toEqual([]);
    const { bindings } = await read.mock.results[0]!.value;
    expect(bindings).toHaveLength(1);
    for (const column of ['dates', 'legacy']) {
      const entries = bindings[0][column].replaceAll('"', '').split('|');
      expect(entries).toHaveLength(8);
      expect(new Set(entries).size).toBe(8);
    }
  });

  it('uses the profile timestamp if all matching dates are invalid', async () => {
    const root = peerProfile('peer-a', ago(2 * HOUR));
    const { discovery } = await fixture([...root, ...['bad', ago(-AGENT_LAST_SEEN_CLOCK_SKEW_MS - 1)].map(date => ({
      subject: root[0]!.subject, graph: AGENT_REGISTRY_GRAPH, predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-a ${date}"`,
    }))]);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, { limit: 1, nowMs: NOW, staleAfterMs: HOUR })).toEqual([]);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, { limit: 1, nowMs: NOW, staleAfterMs: 3 * HOUR })).toEqual(['peer-a']);
  });

  it('ranks distinct peers once across registry and VM, retaining dates outside a per-graph cutoff', async () => {
    const size = 4 * MAX_AGENT_PEER_PAGE_SIZE;
    const old = Array.from({ length: size }, (_, i) => peerProfile(`a-${String(i).padStart(4, '0')}`, ago(3 * HOUR))).flat();
    const graph = knowledgeAssetLayerGraphUri(AGENT_REGISTRY_CONTEXT_GRAPH, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(`did:dkg:base:8453/${WALLET}/41`, 1));
    const root = peerProfile('z-copy', ago(5 * HOUR));
    const fast = peerProfile('z-live', ago(30_000));
    const { discovery } = await fixture([...old, ...fast,
      ...fast.map(q => ({ ...q, subject: 'urn:alias:fast' })),
      ...root, { subject: root[0]!.subject, graph: AGENT_REGISTRY_GRAPH,
        predicate: AGENT_DATED_PEER_PREDICATE, object: `"z-copy ${ago(5 * HOUR)}"` },
      ...peerProfile('z-copy', ago(60_000)).map(q => ({ ...q, graph })),
    ]);
    const peers = await discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW, staleAfterMs: HOUR,
      isLive: peer => peer === 'a-4093' || peer === 'a-4094' });
    expect(peers).toEqual(['z-live', 'a-4093', 'a-4094']);
  }, 30_000);

  it('checks liveness beyond a full stale page before ordering and limiting', async () => {
    const others = Array.from({ length: 4 * MAX_AGENT_PEER_PAGE_SIZE }, (_, i) =>
      peerProfile(`a-${String(i).padStart(4, '0')}`, ago(HOUR))).flat();
    const legacy = peerProfile('legacy', 'Fri, 30 Oct 2026 10:00:00 GMT');
    const { discovery, store } = await fixture([...others, ...legacy]);
    const options = { limit: 2, staleAfterMs: HOUR / 2, nowMs: NOW, isLive: (peer: string) => peer === 'legacy' || peer === 'a-4095' };
    expect(await discovery.findCurrentAgentPeerIds(WALLET, options)).toEqual(['a-4095', 'legacy']);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, { ...options, limit: 1, isLive: peer => peer === 'legacy' }))
      .toEqual(['legacy']);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, { ...options, limit: 1 })).toEqual(['a-4095']);
    // The new alias is still lexically below every ISO competitor. Its
    // parsed age must outrank a live 90-minute peer after filtering.
    await store.insert([
      ...peerProfile('legacy', ago(75 * 60_000)).map(q => ({ ...q, subject: 'urn:alias:recent' })),
      ...peerProfile('legacy-older', 'Fri, 30 Oct 2026 10:30:00 GMT'),
    ]);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, { ...options, isLive: peer => peer.startsWith('legacy') }))
      .toEqual(['legacy', 'legacy-older']);
  }, 30_000);

  it.each(['group', 'length', 'partial', 'partial-length'])('suppresses an oversized %s before returning date evidence', async kind => {
    const root = peerProfile('oversized', ago(0));
    const graph = kind.startsWith('partial') ? knowledgeAssetLayerGraphUri(AGENT_REGISTRY_CONTEXT_GRAPH,
      MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(`did:dkg:base:8453/${WALLET}/41`, 1)) : AGENT_REGISTRY_GRAPH;
    const { engine, discovery } = await fixture([...root, ...Array.from({ length: kind.endsWith('length') ? 1 : 1025 }, (_, i) => ({
      subject: root[0]!.subject, graph,
      predicate: kind === 'group' ? AGENT_DATED_PEER_PREDICATE : `${DKG}lastSeen`,
      object: `"${kind.endsWith('length') ? 'X'.repeat(1025) : (kind === 'group' ? 'oversized ' : '') + ago(i + HOUR)}"`,
    }))]);
    const read = vi.spyOn(engine, 'query');
    const result = discovery.findCurrentAgentPeerIds(WALLET, { limit: 1, nowMs: NOW }).catch(e => e);
    const failure = await result;
    const { bindings } = await read.mock.results[0]!.value;
    expect(bindings).toHaveLength(1);
    if (kind.startsWith('partial')) {
      expect(failure).toEqual(['oversized']);
      expect(bindings[0].legacy).toContain(encodeURIComponent(ago(0)));
      return;
    }
    expect(bindings[0].overflow).toContain('over');
    expect(bindings[0].dates.replaceAll('"', '')).toBe('');
    expect(bindings[0].legacy.replaceAll('"', '')).toBe('');
    expect(failure.message).toMatch(/evidence.*budget/);
  });

  it('keeps a current peer when equivalent stale aliases would exceed the raw row budget', async () => {
    const profile = peerProfile('stale', ago(0)).filter(q =>
      ['type', 'peerId', 'agentAddress', 'lastSeen'].includes(q.predicate.split('#').at(-1)!));
    const aliases = Array.from({ length: 32_768 }, (_, i) => {
      const subject = `urn:alias:${i}`;
      return [...profile.map(q => ({ ...q, subject })), {
        subject, graph: AGENT_REGISTRY_GRAPH, predicate: AGENT_DATED_PEER_PREDICATE,
        object: `"stale ${ago(3 * HOUR)}"`,
      }];
    }).flat();
    const { discovery } = await fixture([...aliases, ...peerProfile('live', ago(60_000))]);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, { limit: 1, nowMs: NOW, staleAfterMs: HOUR })).toEqual(['live']);
  }, 60_000);

  it('keeps other registries and private partitions out of the timestamp set', async () => {
    const root = peerProfile('local', ago(0));
    const privateVm = `${AGENT_REGISTRY_GRAPH}/_verifiable_memory/${WALLET}/41/_private/hidden`;
    const { discovery } = await fixture([...root, ...['did:dkg:context-graph:unrelated', `${AGENT_REGISTRY_GRAPH}/_private`, privateVm].flatMap(graph => [
      { subject: root[0]!.subject, graph, predicate: AGENT_DATED_PEER_PREDICATE, object: `"local ${ago(4 * HOUR)}"` },
      { subject: root[0]!.subject, graph, predicate: `${DKG}agentAddress`, object: `"${WALLET}"` },
    ])]);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, { limit: 1, nowMs: NOW, staleAfterMs: HOUR }))
      .toEqual(['local']);
  });

  it('treats quote characters in a lexical timestamp as data', async () => {
    const root = peerProfile('quoted', undefined);
    const { discovery } = await fixture([...root, {
      subject: root[0]!.subject, graph: AGENT_REGISTRY_GRAPH, predicate: `${DKG}lastSeen`,
      object: JSON.stringify(`"${ago(3 * HOUR)}"`),
    }]);
    expect(await discovery.findCurrentAgentPeerIds(WALLET, { limit: 1, nowMs: NOW, staleAfterMs: HOUR }))
      .toEqual(['quoted']);
  });

  it('rejects an over-budget store response with small groups of short literals', async () => {
    // Each subject has 900 distinct dates of fewer than 900 characters.
    // Percent-encoding the spaces alone puts 8 groups over 16 MiB.
    const groups = Array.from({ length: 8 }, (_, n) => {
      const quads = peerProfile(`peer-${n}`, undefined);
      return [...quads, ...Array.from({ length: 900 }, (_, i) => ({
        subject: quads[0]!.subject, graph: AGENT_REGISTRY_GRAPH, predicate: `${DKG}lastSeen`,
        object: `"${' '.repeat(820)}${i}"`,
      }))];
    });
    const { discovery } = await fixture(groups.flat());
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 1, nowMs: NOW }))
      .rejects.toMatchObject({ code: 'STORE_RESPONSE_TOO_LARGE', maxBytes: 16 * 1024 * 1024 });
  }, 30_000);

  it('accepts 32,768 distinct profile observations and rejects one more on the real registry', async () => {
    const profile = peerProfile('a', ago(0));
    const term = profile.find(q => q.predicate === `${DKG}peerId`)!;
    const rows = Array.from({ length: 32_767 }, (_, i) => ({ ...term, object: `"peer-${i}"` }));
    const older = { ...term, predicate: `${DKG}lastSeen`, object: `"${ago(HOUR)}"` };
    // Reverse the insertion order on the alias of peer a. It has the
    // same date set, so its evidence must not consume the last row.
    const alias = [...profile, older].reverse().map(q => ({ ...q, subject: 'urn:alias:reverse' }));
    const graph = knowledgeAssetLayerGraphUri(AGENT_REGISTRY_CONTEXT_GRAPH, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(`did:dkg:base:8453/${WALLET}/41`, 1));
    const pair = (subject: string, reverse: boolean) => {
      const values = ['2026-10-30T00:00:00Z', '2026-10-30T01:00:00+01:00'];
      if (reverse) values.reverse();
      return [AGENT_REGISTRY_GRAPH, graph].flatMap((copy, i) => [
        { ...term, subject, graph: copy },
        { ...older, subject, graph: copy, object: `"${values[i]}"^^<http://www.w3.org/2001/XMLSchema#dateTime>` },
      ]);
    };
    const { discovery, store } = await fixture([...profile, older, ...rows, ...alias,
      ...pair(term.subject, false), ...pair('urn:alias:reverse', true)]);
    const options = { limit: 1, nowMs: NOW };
    expect(await discovery.findCurrentAgentPeerIds(WALLET, options)).toEqual(['a']);
    await store.insert([{ ...term, object: '"overflow"' }]);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, options)).rejects.toThrow(/evidence.*budget/);
  }, 60_000);

  it.each([[60_000, 3 * HOUR], [3 * HOUR, 60_000]])('takes the newest date with ages %i and %i', async (a, b) => {
    const engine = {
      query: async () => ({ bindings: [a, b].map(age => ({
        peerId: '"peer-a"', legacy: encodeURIComponent(ago(3 * HOUR)), dates: encodeURIComponent(`peer-a ${ago(age)}`),
      })) }),
    };
    const stubbed = new DiscoveryClient(engine as unknown as DKGQueryEngine);
    await expect(stubbed.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW, staleAfterMs: 2 * HOUR })).resolves.toEqual(['peer-a']);
  });

  it('take a peer\'s own date over its profile\'s lastSeen, whichever the store holds', async () => {
    const quads = buildAgentProfile({ peerId: 'peer-old', name: 'a', skills: [], agentAddress: WALLET, lastSeen: ago(6 * HOUR) }).quads;
    const subject = quads[0]!.subject;
    const { discovery } = await fixture([
      ...quads,
      ...buildAgentProfile({ peerId: 'peer-live', name: 'a', skills: [], agentAddress: WALLET, lastSeen: ago(6 * HOUR) }).quads,
      { subject, predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-old ${ago(3 * HOUR)}"`, graph: AGENT_REGISTRY_GRAPH },
      { subject, predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-live ${ago(60_000)}"`, graph: AGENT_REGISTRY_GRAPH },
      { subject, predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-live ${ago(4 * HOUR)}"`, graph: AGENT_REGISTRY_GRAPH },
      { subject, predicate: AGENT_DATED_PEER_PREDICATE, object: `"peer-old ${ago(-AGENT_LAST_SEEN_CLOCK_SKEW_MS - 1)}"`, graph: AGENT_REGISTRY_GRAPH },
      { subject, predicate: AGENT_DATED_PEER_PREDICATE, object: '"peer-live not-a-date"', graph: AGENT_REGISTRY_GRAPH },
    ]);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW })).resolves.toEqual(['peer-live', 'peer-old']);
    await expect(discovery.findCurrentAgentPeerIds(WALLET, { limit: 8, nowMs: NOW, staleAfterMs: 2 * HOUR })).resolves.toEqual(['peer-live']);
  });
});
