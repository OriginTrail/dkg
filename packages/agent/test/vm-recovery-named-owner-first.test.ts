/**
 * A new member of a private graph may not have the owner in its list of agents yet, and the graph's metadata,
 * which brings it, is refreshed at most once in 30 seconds. The node that the metadata names is asked first anyway.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contextGraphDataGraphUri, contextGraphMetaGraphUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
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
  return { h, node, dialled, missing, pass, asked: () => h.fetched.map(({ peerId }) => peerId) };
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
    let passes = 0;
    let goesOn = true;
    while (goesOn && m.missing().length > 0) {
      passes += 1;
      goesOn = (await m.pass()).hasImmediateRecoveryWork;
    }
    expect(m.missing()).toEqual([]);
    expect({ passes, dialled: m.dialled.length }).toEqual({ passes: 2, dialled: 1 });
  });
});
