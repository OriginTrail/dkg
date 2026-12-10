import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_STORAGE_ACK } from '@origintrail-official/dkg-core';
import { createVmRecoveryHostHarness, type VmRecoveryFetchAnswer } from './_helpers/vm-recovery-host.js';

// A private graph's data stays with its curator: Cores never receive it.
const curator = '12D3KooWAACuratorNode';
const cores = ['12D3KooWCCCore1', '12D3KooWCCCore2', '12D3KooWCCCore3'] as const;
const cg = '0x0000000000000000000000000000000000000001/private-curator-turn';
// The curator started sending, then the transfer stopped partway.
const cutShort: VmRecoveryFetchAnswer = { disposition: 'incomplete', cutShort: true };
const agents: Array<{ stop(): Promise<void> }> = [];

beforeEach(() => vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '0'));
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(agents.splice(0).map((agent) => agent.stop()));
});

/** Missing assets (one by default). The curator gives `curatorAnswers` in turn, then serves them. */
async function harness(options: {
  privateGraph?: boolean;
  peers?: readonly string[];
  targetCount?: number;
  curatorAnswers?: readonly VmRecoveryFetchAnswer[];
  coreAnswer?: VmRecoveryFetchAnswer;
} = {}) {
  const privateGraph = options.privateGraph ?? true;
  const curatorAnswers = [...(options.curatorAnswers ?? [])];
  const h = await createVmRecoveryHostHarness({
    name: 'VmPrivateCuratorTurn', localCgId: cg, peers: options.peers ?? [curator, ...cores],
    targetCount: options.targetCount ?? 1, sizingUnavailable: true, accessPolicy: privateGraph ? 1 : 0,
    targetForOrdinal: (ordinal) => ({ localCgId: cg, onChainCgId: '1', ordinal,
      kaId: String(ordinal), merkleRoot: `root-${ordinal}`, reason: 'no-swm' as const,
      ual: `did:dkg:base:84532/0x0000000000000000000000000000000000000001/${ordinal}` }),
    onFetch: (peer, targets, recovered) => {
      const answer = peer === curator
        ? curatorAnswers.shift() ?? 'found'
        : options.coreAnswer ?? 'clean-absent';
      if (answer === 'found') for (const target of targets) recovered.add(target.ordinal);
      return answer;
    },
  });
  agents.push(h.agent);
  h.internals.resolveCuratorPeerIdsForCg = async () => ({
    peerIds: [curator], curatorIsLocal: false, legacyTripleResolved: false,
  });
  for (const core of cores) {
    h.internals.peerCapabilityRegistry.observe(core, { source: 'identify', protocols: [PROTOCOL_STORAGE_ACK] });
  }
  vi.spyOn(h.agent, 'isPrivateContextGraph').mockResolvedValue(privateGraph);
  return h;
}

type Harness = Awaited<ReturnType<typeof harness>>;
const askedPeers = (h: Harness) => h.fetched.map(({ peerId }) => peerId);
const rotationRecord = (h: Harness) =>
  h.internals.vmReconcileRotationState.get(h.internals.vmReconcileRotationSlotKey(h.targets[0]!));
/** The next pass as the chain scan starts it: the missing assets from the continuation on. */
const nextPassFrom = (h: Harness, ordinal: number) => h.internals.recoverVmReconcileBatch(
  cg, 1n, h.targets.filter((target) => target.ordinal >= ordinal && !h.recovered.has(target.ordinal)),
  100, () => true,
);

describe('private VM recovery after an interrupted curator transfer', () => {
  it('asks the curator again, with no Core in between', async () => {
    const h = await harness({ curatorAnswers: [cutShort] });
    const first = await h.run();
    expect(first.hasImmediateRecoveryWork).toBe(true);
    const second = await h.run();
    expect(askedPeers(h)).toEqual([curator, curator]);
    expect(second.outcomes.get(0)?.status).toBe('reconciled');
    expect(h.recovered.has(0)).toBe(true);
  });

  it('retries a lone curator at once instead of backing off', async () => {
    const h = await harness({ peers: [curator], curatorAnswers: [cutShort] });
    const first = await h.run();
    const record = rotationRecord(h)!;
    expect(first.hasImmediateRecoveryWork).toBe(true);
    expect(record.phase).toBe('collecting');
    expect(record.attemptedPeerIds.has(curator)).toBe(false);
    expect(record.lastAttemptedPeerId).toBeUndefined();
    expect(h.internals.readVmReconcileActiveFetchCooldown(cg)).toBeUndefined();
    await h.run();
    expect(askedPeers(h)).toEqual([curator, curator]);
    expect(h.recovered.has(0)).toBe(true);
  });

  it('yields the pass after one interrupted curator transfer and resumes at that asset', async () => {
    // Every transfer from the curator is cut short, for each of the six missing assets.
    const h = await harness({ targetCount: 6, curatorAnswers: Array<VmRecoveryFetchAnswer>(12).fill(cutShort) });
    const first = await h.run();
    expect(h.fetched).toEqual([{ peerId: curator, uals: [h.targets[0]!.ual] }]);
    expect(first.attemptedOrdinals).toEqual([0]);
    expect(first.outcomes.get(0)?.status).toBe('pending');
    expect(first.continuationOrdinal).toBe(0);
    expect(first.hasImmediateRecoveryWork).toBe(true);

    await nextPassFrom(h, first.continuationOrdinal!);
    expect(h.fetched[1]).toEqual({ peerId: curator, uals: [h.targets[0]!.ual] });
    // The second cut-short transfer in a row spends the turn, and the pass goes on as before.
    expect(askedPeers(h).filter((peer) => peer === curator)).toHaveLength(2);
    expect(askedPeers(h).slice(2)).not.toContain(curator);
  });

  it('keeps the turn once in a row: a second cut-short transfer moves on as before', async () => {
    const h = await harness({ curatorAnswers: [cutShort, cutShort] });
    await h.run();
    await h.run();
    const record = rotationRecord(h)!;
    expect(record.attemptedPeerIds.has(curator)).toBe(true);
    expect(record.streamSetbackPeerIds?.has(curator)).toBe(false);
    await h.run();
    expect(askedPeers(h)).toEqual([curator, curator, cores[0]]);
    expect(h.recovered.has(0)).toBe(false);
  });

  it('moves on from a peer outside the curator tier whose transfer was cut short', async () => {
    const h = await harness({ curatorAnswers: ['clean-absent'], coreAnswer: cutShort });
    await h.run();
    await h.run();
    await h.run();
    expect(askedPeers(h)).toEqual([curator, cores[0], cores[1]]);
  });

  it('moves on when the graph cannot be read as private', async () => {
    const h = await harness({ curatorAnswers: [cutShort] });
    vi.mocked(h.agent.isPrivateContextGraph).mockRejectedValue(new Error('metadata unavailable'));
    await h.run();
    await h.run();
    expect(askedPeers(h)).toEqual([curator, cores[0]]);
  });

  it('leaves the rotation of a public graph as it was', async () => {
    const h = await harness({ privateGraph: false, curatorAnswers: [cutShort] });
    await h.run();
    await h.run();
    expect(askedPeers(h)).toEqual([curator, cores[0]]);
    expect(h.agent.isPrivateContextGraph).toHaveBeenCalledWith(cg);
  });
});
