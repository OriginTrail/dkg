import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOperationContext, PROTOCOL_STORAGE_ACK } from '@origintrail-official/dkg-core';
import type { DKGAgent } from '../src/index.js';
import { EXACT_BATCH_STREAM_PROTOCOL } from '../src/sync/exact-batch-stream-contract.js';
import type { VmRecoveryUpdateContext } from '../src/vm-recovery-footprint.js';
import {
  forgetVmRecoverySize,
  VmRecoverySizeMemory,
  vmRecoverySizingReader,
  type VmRecoverySizeMemoryLimits,
} from '../src/vm-recovery-size-memory.js';
import { createVmRecoveryHostHarness } from './_helpers/vm-recovery-host.js';

const size = (byteSize: bigint, merkleRootsCount = 1n): VmRecoveryUpdateContext =>
  ({ merkleRootsCount, byteSize, merkleLeafCount: 8 });

function fixture(limits: Partial<VmRecoverySizeMemoryLimits> = {}) {
  const clock = { now: 0 };
  const memory = new VmRecoverySizeMemory(limits, () => clock.now);
  const chainRead = vi.fn(async (kaId: bigint, _options?: { signal?: AbortSignal }) => size(kaId * 1_024n));
  const { readUpdateContext } = memory.remembering({ readUpdateContext: chainRead });
  return { clock, memory, chainRead, read: readUpdateContext };
}

describe('VM recovery size memory', () => {
  it('reads the size of an asset once and passes the caller\'s signal on', async () => {
    const f = fixture();
    const { signal } = new AbortController();
    const first = await f.read(7n, { signal });
    expect(first).toEqual(size(7_168n));
    expect(await f.read(7n)).toEqual(first);
    expect(await f.read(8n)).toEqual(size(8_192n));
    expect(f.chainRead.mock.calls).toEqual([[7n, { signal }], [8n, undefined]]);
  });

  it('reads again after an update of that asset, and only of that asset', async () => {
    const f = fixture();
    await f.read(7n);
    await f.read(8n);
    f.memory.forget(7n);
    f.chainRead.mockResolvedValueOnce(size(9_999n, 2n));
    expect(await f.read(7n)).toEqual(size(9_999n, 2n));
    expect(await f.read(8n)).toEqual(size(8_192n));
    expect(f.chainRead.mock.calls.map(([kaId]) => kaId)).toEqual([7n, 8n, 7n]);
  });

  it('does not remember a read that was under way when an update arrived', async () => {
    const f = fixture();
    let answer!: (context: VmRecoveryUpdateContext) => void;
    f.chainRead.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const overtaken = f.read(7n);
    f.memory.forget(7n);
    answer(size(1n));
    expect(await overtaken).toEqual(size(1n));
    expect(await f.read(7n)).toEqual(size(7_168n));
    expect(f.chainRead).toHaveBeenCalledTimes(2);
  });

  it('reads again once a size is as old as the limit', async () => {
    const f = fixture({ maxAgeMs: 1_000 });
    await f.read(7n);
    f.clock.now = 999;
    await f.read(7n);
    expect(f.chainRead).toHaveBeenCalledTimes(1);
    f.clock.now = 1_000;
    await f.read(7n);
    expect(f.chainRead).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no version yet', { merkleRootsCount: 0n, byteSize: 0n, merkleLeafCount: 0 }],
    ['no bytes', { merkleRootsCount: 1n, byteSize: 0n, merkleLeafCount: 8 }],
    ['no leaves', { merkleRootsCount: 1n, byteSize: 1_024n, merkleLeafCount: 0 }],
  ])('does not remember an answer with %s', async (_name, context) => {
    const f = fixture();
    f.chainRead.mockResolvedValueOnce(context);
    expect(await f.read(7n)).toEqual(context);
    expect(await f.read(7n)).toEqual(size(7_168n));
  });

  it('does not remember a failed read', async () => {
    const f = fixture();
    f.chainRead.mockRejectedValueOnce(new Error('endpoint down'));
    await expect(f.read(7n)).rejects.toThrow('endpoint down');
    expect(await f.read(7n)).toEqual(size(7_168n));
  });

  it('keeps the sizes used last when it is full', async () => {
    const f = fixture({ maxAssets: 2 });
    await f.read(1n);
    await f.read(2n);
    await f.read(1n);
    await f.read(3n);
    await f.read(1n);
    await f.read(2n);
    expect(f.chainRead.mock.calls.map(([kaId]) => kaId)).toEqual([1n, 2n, 3n, 2n]);
  });

  it('keeps one memory per host and offers no reader when the adapter has no size read', async () => {
    const getKnowledgeAssetUpdateContext = vi.fn(async () => size(1_024n));
    const chain = { getKnowledgeAssetUpdateContext } as unknown as Parameters<typeof vmRecoverySizingReader>[1];
    const [first, second] = [{}, {}];
    await vmRecoverySizingReader(first, chain)!.readUpdateContext(7n);
    await vmRecoverySizingReader(first, chain)!.readUpdateContext(7n);
    expect(getKnowledgeAssetUpdateContext).toHaveBeenCalledTimes(1);
    await vmRecoverySizingReader(second, chain)!.readUpdateContext(7n);
    expect(getKnowledgeAssetUpdateContext).toHaveBeenCalledTimes(2);
    forgetVmRecoverySize(first, 7n);
    await vmRecoverySizingReader(first, chain)!.readUpdateContext(7n);
    await vmRecoverySizingReader(second, chain)!.readUpdateContext(7n);
    expect(getKnowledgeAssetUpdateContext).toHaveBeenCalledTimes(3);
    expect(vmRecoverySizingReader({}, {})).toBeNull();
  });
});

describe('VM recovery size memory in the recovery pass', () => {
  const agents: DKGAgent[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await Promise.all(agents.splice(0).map((agent) => agent.stop()));
  });

  it('asks the size of an asset no peer delivers once, and again after its update or a stop', async () => {
    vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '1');
    const cg = '0x0000000000000000000000000000000000000001/size-memory';
    const core = '12D3KooWSizeMemoryStreamCore';
    const h = await createVmRecoveryHostHarness({
      name: 'VmRecoverySizeMemory', localCgId: cg, peers: [core], targetCount: 1,
      targetForOrdinal: (ordinal) => ({
        localCgId: cg, onChainCgId: '1', ordinal, kaId: String(ordinal + 1), merkleRoot: '', reason: 'no-swm' as const,
        ual: `did:dkg:base:84532/0x0000000000000000000000000000000000000001/${ordinal + 1}`,
      }),
      onFetch: () => 'incomplete',
    });
    agents.push(h.agent);
    h.internals.peerCapabilityRegistry.observe(core, { source: 'identify-snapshot', protocols: [PROTOCOL_STORAGE_ACK] });
    vi.spyOn(h.agent, 'getPeerProtocols').mockResolvedValue([EXACT_BATCH_STREAM_PROTOCOL]);
    vi.spyOn(h.agent, 'resolveRegisteredContextGraphAuthority').mockResolvedValue({ kind: 'public', onChainId: '1' } as never);
    const sizing = vi.spyOn(h.chainAdapter, 'getKnowledgeAssetUpdateContext');
    const pass = async () => {
      h.internals.vmReconcileRotationPolicy.clear();
      h.internals.clearVmReconcileActiveFetchCooldown(cg);
      await h.run();
    };

    for (let count = 0; count < 4; count += 1) await pass();
    expect(h.fetched).toHaveLength(4);
    expect(sizing).toHaveBeenCalledTimes(1);

    await h.agent.handleKAUpdatedNudge(1n, new Uint8Array(32).fill(1), createOperationContext('system'));
    await pass();
    await pass();
    expect(h.fetched).toHaveLength(6);
    expect(sizing).toHaveBeenCalledTimes(2);

    // A stopped agent hears of no update, so it starts again without sizes.
    h.internals.closeVmReconcileRotationState();
    h.internals.openVmReconcileRotationState();
    await pass();
    expect(h.fetched).toHaveLength(7);
    expect(sizing).toHaveBeenCalledTimes(3);
  });
});
