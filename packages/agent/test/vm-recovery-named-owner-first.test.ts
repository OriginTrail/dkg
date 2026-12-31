/**
 * A new member of a private graph may not have the owner in its list of agents yet, and the graph's metadata,
 * which brings it, is refreshed at most once in 30 seconds. The node that the metadata names is asked first anyway.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contextGraphDataGraphUri, contextGraphMetaGraphUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import { connectToGraphOwner } from '../src/swm/relay-only-share-routes.js';
import { connectNamedOwner, NAMED_OWNER_CONNECT_WAIT_MS, NAMED_OWNER_DIAL_PAUSE_MS } from '../src/vm-recovery-named-owner.js';
import { createVmRecoveryHostHarness } from './_helpers/vm-recovery-host.js';

const WALLET = '0x00000000000000000000000000000000000000ab';
const CG = `${WALLET}/named-owner`;
const OWNER = '12D3KooWZOwnerNode';
const CORES = ['12D3KooWACore1', '12D3KooWACore2', '12D3KooWACore3', '12D3KooWACore4'];

const agents: { stop(): Promise<void> }[] = [];
beforeEach(() => vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '0'));
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(agents.splice(0).map((agent) => agent.stop()));
});

interface Member {
  metaRefreshTimestamps: Map<string, number>;
  vmReconcileCuratorPeersByCg: Map<string, string[]>;
  resolveCuratorPeerIdsForCg?: unknown;
}

/** A member with Cores connected and the owner's node known only as the options say. */
async function member(options: {
  /** What the list of agents answers for the owner's wallet, look by look; the last answer stays. */
  readonly listed?: readonly (readonly string[])[];
  readonly named?: boolean;
  readonly accessPolicy?: 'private' | 'public';
  readonly holders?: readonly string[];
  readonly offline?: readonly string[];
  readonly connected?: readonly string[];
  readonly assets?: number;
} = {}) {
  const connected = [...(options.connected ?? CORES)];
  const holders = options.holders ?? [OWNER];
  const h = await createVmRecoveryHostHarness({
    name: 'VmNamedOwner', localCgId: CG, peers: connected, targetCount: options.assets ?? 1, sizingUnavailable: true,
    accessPolicy: options.accessPolicy === 'public' ? 0 : 1,
    targetForOrdinal: (ordinal) => ({ localCgId: CG, onChainCgId: '1', ordinal, kaId: String(ordinal),
      merkleRoot: `root-${ordinal}`, reason: 'no-swm' as const, ual: `did:dkg:mock:31337/${WALLET}/${ordinal}` }),
    onFetch: (peerId, targets, recovered) => {
      if (!holders.includes(peerId)) return 'clean-absent';
      for (const { ordinal } of targets) recovered.add(ordinal);
      return 'found';
    },
  });
  agents.push(h.agent);
  const node = h.agent as unknown as Member;
  delete node.resolveCuratorPeerIdsForCg;
  h.internals.preferredSyncPeers.delete(CG);
  const graph = contextGraphMetaGraphUri(CG);
  const subject = contextGraphDataGraphUri(CG);
  await h.agent.store.insert([
    { graph, subject, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: `"${options.accessPolicy ?? 'private'}"` },
    { graph, subject, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: `did:dkg:agent:${WALLET}` },
    ...(options.named === false ? []
      : [{ graph, subject, predicate: DKG_ONTOLOGY.DKG_CREATOR, object: `did:dkg:agent:${OWNER}` }]),
  ]);
  // The metadata was refreshed a moment ago.
  node.metaRefreshTimestamps.set(CG, Date.now());
  const listed = [...(options.listed ?? [[]])];
  vi.spyOn(h.agent.discovery, 'findAgentPeerPageByAddress').mockImplementation(async () => (
    { peerIds: [...(listed.length > 1 ? listed.shift()! : listed[0]!)], nextAfterPeerId: null }));
  const dialled: string[] = [];
  h.internals.node.libp2p.getConnections = () => connected.map((peerId) => ({ remotePeer: { toString: () => peerId } }));
  h.internals.ensurePeerConnected = async (peerId) => {
    dialled.push(peerId);
    if (options.offline?.includes(peerId) !== true) connected.push(peerId);
  };
  const missing = () => h.targets.filter(({ ordinal }) => !h.recovered.has(ordinal));
  const pass = () => h.internals.recoverVmReconcileBatch(CG, 1n, missing(), 100, () => true);
  /** Passes follow at once while there is somebody left to ask. How many it took. */
  const round = async () => {
    let passes = 0;
    let goesOn = true;
    while (goesOn && missing().length > 0) {
      passes += 1;
      goesOn = (await pass()).hasImmediateRecoveryWork;
    }
    return passes;
  };
  const connect = (peerId: string) => { connected.push(peerId); };
  return { h, node, dialled, missing, pass, round, connect, asked: () => h.fetched.map(({ peerId }) => peerId) };
}

describe('the owner of a private graph that a new member has just joined', () => {
  it('is asked first when only the metadata names its node', async () => {
    const m = await member();
    await m.pass();
    expect(m.asked()).toEqual([OWNER]);
    expect(m.missing()).toEqual([]);
  });

  it('is asked first when the list of agents names its node', async () => {
    const m = await member({ named: false, listed: [[OWNER]] });
    await m.pass();
    expect(m.asked()).toEqual([OWNER]);
  });

  it('is asked first when its node comes into the list during the pass', async () => {
    const m = await member({ listed: [[], [], [OWNER]] });
    await m.pass();
    expect(m.asked()).toEqual([OWNER]);
  });

  it('is not looked for when nothing names its node', async () => {
    const m = await member({ named: false });
    await m.pass();
    expect(m.asked()).toEqual([CORES[0]]);
    expect(m.dialled).toEqual([]);
    expect(m.node.vmReconcileCuratorPeersByCg.has(CG)).toBe(false);
  });

  it('comes in its usual turn for a public graph, which every Core has', async () => {
    const m = await member({ accessPolicy: 'public', holders: CORES });
    await m.pass();
    expect(m.asked()).toEqual([CORES[0]]);
    expect(m.dialled).toEqual([]);
  });

  it('proves nothing about the asset when its node does not have it yet', async () => {
    const holders: string[] = [];
    const m = await member({ holders, connected: [CORES[0]!] });
    let now = 1_000;
    m.h.internals.vmReconcileRotationNow = () => now;
    const nextPass = async () => { m.h.internals.clearVmReconcileActiveFetchCooldown(CG); return m.pass(); };
    await nextPass();
    await nextPass();
    expect(m.asked()).toEqual([OWNER, CORES[0]]);
    const record = [...m.h.internals.vmReconcileRotationPolicy.inspection.values()][0]!;
    expect(record.curatorRosterConfirmed).toBe(false);
    expect(record.phase).toBe('collecting');
    holders.push(OWNER);
    now = record.nextRetryAt;
    await nextPass();
    expect(m.asked()).toEqual([OWNER, CORES[0], OWNER]);
    expect(m.missing()).toEqual([]);
  });

  it('leaves the assets to another member when its node is off', async () => {
    const other = '12D3KooWBOtherMember';
    const m = await member({ offline: [OWNER], connected: [other], holders: [other], assets: 5 });
    expect(await m.round()).toBe(1);
    expect(m.missing()).toEqual([]);
    expect(m.dialled).toEqual([OWNER]);
  });

  it('is dialled once, not once for each of 30 assets, when its node is off', async () => {
    const m = await member({ offline: [OWNER], assets: 30, holders: [] });
    await m.round();
    m.h.internals.clearVmReconcileActiveFetchCooldown(CG);
    await m.round();
    expect(m.dialled).toEqual([OWNER]);
    expect(m.asked()).not.toContain(OWNER);
  });

  it('is asked in the next round when its node connects later', async () => {
    const m = await member({ offline: [OWNER], assets: 3 });
    await m.round();
    expect(m.missing()).toHaveLength(3);
    m.connect(OWNER);
    m.h.internals.clearVmReconcileActiveFetchCooldown(CG);
    const before = m.asked().length;
    await m.round();
    expect(m.asked()[before]).toBe(OWNER);
    expect(m.missing()).toEqual([]);
    expect(m.dialled).toEqual([OWNER]);
  });

  it('is waited for only three seconds, and asked anew when a slower connection stands', async () => {
    const other = '12D3KooWBOtherMember';
    const m = await member({ connected: [other], holders: [other, OWNER] });
    const askAnew = vi.spyOn(m.h.agent, 'scheduleVmRecoveryForResolvedCurators').mockReturnValue(undefined);
    let connected!: () => void;
    m.h.internals.ensurePeerConnected = () => new Promise((resolve) => { connected = () => { m.connect(OWNER); resolve(); }; });
    const startedAt = performance.now();
    await m.pass();
    expect(performance.now() - startedAt).toBeGreaterThan(NAMED_OWNER_CONNECT_WAIT_MS - 100);
    expect(performance.now() - startedAt).toBeLessThan(NAMED_OWNER_CONNECT_WAIT_MS + 2_000);
    expect(m.asked()).toEqual([other]);
    expect(askAnew).not.toHaveBeenCalled();
    connected();
    await vi.waitFor(() => expect(askAnew).toHaveBeenCalledExactlyOnceWith([CG]));
    expect(m.h.agent.graphOwnerPeers().mayConnect(OWNER)).toBe(true);
  }, 15_000);

  it.each([
    ['stands for a moment', undefined, 1],
    ['is refused', new Error('not of this network'), 0],
  ])('is dialled once a minute when a slow connection %s', async (_what, refusal, passesAnew) => {
    const other = '12D3KooWBOtherMember';
    const connected = [other];
    const m = await member({ connected, holders: [], assets: 2 });
    m.h.internals.node.libp2p.getConnections = () => connected.map((peerId) => ({ remotePeer: { toString: () => peerId } }));
    const askAnew = vi.spyOn(m.h.agent, 'scheduleVmRecoveryForResolvedCurators').mockReturnValue(undefined);
    let dials = 0;
    let end!: () => void;
    m.h.internals.ensurePeerConnected = (peerId) => {
      if (peerId !== OWNER) return Promise.resolve();
      dials += 1;
      return new Promise((resolve, reject) => {
        end = () => { connected.push(OWNER); if (refusal === undefined) resolve(); else reject(refusal); };
      });
    };
    await m.pass();
    end();
    await new Promise((resolve) => setTimeout(resolve, 0));
    connected.splice(connected.indexOf(OWNER), 1);
    m.h.internals.clearVmReconcileActiveFetchCooldown(CG);
    // A dial would start before the first wait of this pass ends.
    await m.pass();
    expect(dials).toBe(1);
    expect(askAnew).toHaveBeenCalledTimes(passesAnew);
  }, 15_000);

  it('is dialled by a search for the owner right after a dial here that had no address', async () => {
    const m = await member({ offline: [OWNER], holders: [] });
    await m.pass();
    expect(m.dialled).toEqual([OWNER]);
    const connect = vi.fn(async () => true);
    const reached = await connectToGraphOwner(
      { ...m.h.agent.graphOwnerConnectionPortsV1(), ownerPeerIds: async () => [OWNER], isConnected: () => false, connect }, CG,
    );
    expect(connect).toHaveBeenCalledOnce();
    expect(reached).toEqual([OWNER]);
  });
});

describe('the dial to the owner\'s node', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function dialler(dialMs: number) {
    const agent = {};
    let connected = false;
    const connect = vi.fn(() => new Promise<void>((resolve) => { setTimeout(() => { connected = true; resolve(); }, dialMs); }));
    const late = vi.fn();
    const ask = (graph: string) => connectNamedOwner({
      agent, peerId: OWNER, isConnected: () => connected, connect, connectedLate: () => late(graph),
    });
    return { ask, connect, late, drop: () => { connected = false; } };
  }

  it('serves all graphs of the owner that ask while it runs', async () => {
    const d = dialler(1_000);
    const first = d.ask('one');
    await vi.advanceTimersByTimeAsync(200);
    const second = d.ask('two');
    await vi.advanceTimersByTimeAsync(800);
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(d.connect).toHaveBeenCalledOnce();
  });

  it('tells every graph that waited when it takes longer, and holds nobody up after the wait', async () => {
    const d = dialler(5_000);
    const first = d.ask('one');
    await vi.advanceTimersByTimeAsync(2_000);
    const second = d.ask('two');
    await vi.advanceTimersByTimeAsync(NAMED_OWNER_CONNECT_WAIT_MS - 2_000);
    expect(await Promise.all([first, second])).toEqual([false, false]);
    expect(await d.ask('three')).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(d.late.mock.calls).toEqual([['one'], ['two']]);
    expect(d.connect).toHaveBeenCalledOnce();
  });

  it('is made again a minute after the last one began', async () => {
    const d = dialler(100);
    const first = d.ask('one');
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toBe(true);
    d.drop();
    await vi.advanceTimersByTimeAsync(NAMED_OWNER_DIAL_PAUSE_MS - 101);
    expect(await d.ask('one')).toBe(false);
    expect(d.connect).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    const again = d.ask('one');
    await vi.advanceTimersByTimeAsync(100);
    expect(await again).toBe(true);
    expect(d.connect).toHaveBeenCalledTimes(2);
  });

  it('is made again at once when the clock was set back after the last one', async () => {
    const d = dialler(100);
    const first = d.ask('one');
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toBe(true);
    d.drop();
    vi.setSystemTime(Date.now() - 60 * 60_000);
    const again = d.ask('one');
    await vi.advanceTimersByTimeAsync(100);
    expect(await again).toBe(true);
    expect(d.connect).toHaveBeenCalledTimes(2);
  });

  it('leaves no unhandled rejection when it fails after the clock jumped past the wait', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      // Not a vi.fn(): that one handles the rejection itself.
      let dials = 0;
      const jump = () => {
        dials += 1;
        vi.setSystemTime(Date.now() + NAMED_OWNER_CONNECT_WAIT_MS);
        return Promise.reject(new Error('out of reach'));
      };
      expect(await connectNamedOwner({
        agent: {}, peerId: OWNER, isConnected: () => false, connect: jump, connectedLate: vi.fn(),
      })).toBe(false);
      vi.useRealTimers();
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      expect(dials).toBe(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
