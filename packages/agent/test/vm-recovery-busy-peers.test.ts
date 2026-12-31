// SPDX-License-Identifier: Apache-2.0
/**
 * What a node asks of Cores that answer BUSY, counted over a simulated clock:
 * the agent's own passes, requester and store. Only the wire, the peers'
 * admission, the graph's authority, the chain and the clock are stand-ins.
 * "Before" is the same node with every busy peer asked as if it were the only one.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@origintrail-official/dkg-core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@origintrail-official/dkg-core')>(), exchangeExperimentalExactBatch: vi.fn(),
}));

import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  MemoryLayer, PROTOCOL_STORAGE_ACK, createGraphKnowledgeAssetScope, exchangeExperimentalExactBatch,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import { quadToNQuad, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { DKGAgent } from '../src/index.js';
import { buildReconciledKnowledgeAssetUal, packKnowledgeAssetIdFromIdentity } from '../src/ka-identity.js';
import { EXACT_BATCH_FRAME_KIND as K, EXACT_BATCH_STREAM_PROTOCOL, type ExactBatchFrame } from '../src/sync/exact-batch-stream-contract.js';
import { EXACT_BATCH_STREAM_BUSY_RETRY } from '../src/sync/requester/exact-recovery-transport.js';
import { VmRecoveryMissingAssets } from '../src/vm-recovery-missing-assets.js';
import { VmRecoveryStreamSetbackPolicy } from '../src/vm-recovery-stream-setback-policy.js';
import type { VmRecoveryHostInternals } from './_helpers/vm-recovery-host.js';

const CG = 'busy-peers';
const START = 1_800_000_000_000;
const SECOND = 1_000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
const PAUSES: readonly number[] = EXACT_BATCH_STREAM_BUSY_RETRY.backoffMs;
const encode = (text: string) => new TextEncoder().encode(text);
const realSetTimeout = globalThis.setTimeout;
const agents: DKGAgent[] = [];

beforeEach(() => {
  vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '1');
  vi.useFakeTimers({ toFake: ['Date'], now: START });
});
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  vi.mocked(exchangeExperimentalExactBatch).mockReset();
  await Promise.all(agents.splice(0).map((agent) => agent.stop()));
});

/** A node that lacks `assets` assets, and Cores of which `busy` says who answers BUSY, after `answerMs`. */
async function node(options: {
  readonly cores: number; readonly assets?: number; readonly answerMs?: number;
  readonly busy: (core: number, elapsedMs: number) => boolean;
  /** Cores that do not have the assets. */
  readonly missing?: (core: number) => boolean;
}) {
  vi.setSystemTime(START);
  const elapsed = () => Date.now() - START;
  const cores = Array.from({ length: options.cores }, (_, index) => `12D3KooWCore${index}`);
  const chain = new MockChainAdapter();
  const { contextGraphId } = await chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1 });
  const frames = new Map<string, (assetIndex: number) => ExactBatchFrame[]>();
  for (let index = 0; index < (options.assets ?? 1); index += 1) {
    const kaId = packKnowledgeAssetIdFromIdentity({ agentAddress: '0x9277a1a194fcadbb60d8df0c472e7909ead50e33', kaNumber: BigInt(index + 1) });
    const ual = buildReconciledKnowledgeAssetUal(chain.chainId, await chain.getDKGKnowledgeAssetsAddress(), kaId);
    const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1));
    const data: Quad[] = [{ graph, subject: `urn:asset:${index}`, predicate: 'urn:value', object: '"here"' }];
    const root = computeFlatKCRootV10(data, []);
    chain.__registerKC({ kaId, contextGraphId, merkleRootHex: ethers.hexlify(root), chunks: [],
      merkleLeafCount: data.length, byteSize: 1_024n });
    const meta = generateGraphKnowledgeAssetMetadata({ ual, contextGraphId: CG, assertionGraph: graph, assertionVersion: '1',
      merkleRoot: root, publisherPeerId: cores[0]!, accessPolicy: 'public', timestamp: new Date(0), publicTripleCount: 1, privateTripleCount: 0 },
    { status: 'confirmed', confirmation: { kind: 'finalized-materialization', provenance: {
      batchId: kaId, materializedVersion: { blockNumber: 1, txIndex: 0 } } } });
    const rows = (kind: number, quads: Quad[], assetIndex: number) => (
      { kind, assetIndex, sequence: 0, payload: encode(`${quads.map(quadToNQuad).join('\n')}\n`) }) as ExactBatchFrame;
    frames.set(ual, (assetIndex) => [rows(K.META, meta, assetIndex), rows(K.DATA, data, assetIndex),
      { kind: K.ASSET_END, assetIndex, sequence: 1, payload: new Uint8Array() }]);
  }
  const wallet = ethers.Wallet.createRandom();
  chain.signMessage = async (digest: Uint8Array) => {
    const signature = ethers.Signature.from(await wallet.signMessage(digest));
    return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
  };

  const asked: Array<{ at: number; core: number; busy: boolean; assets: number }> = [];
  // The next pause of the requester passes on the simulated clock; every other timer is a real one, such as the time limit
  // of a question to the store, which can be as long as a pause.
  let pauseDue = false;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...rest: unknown[]) => {
    if (!pauseDue || !PAUSES.includes(ms!) || !new Error().stack!.includes('exact-batch-stream-')) return realSetTimeout(run, ms, ...rest as []);
    pauseDue = false;
    vi.setSystemTime(Date.now() + ms!);
    return realSetTimeout(run, 0);
  }) as typeof setTimeout);
  vi.mocked(exchangeExperimentalExactBatch).mockImplementation(async (_router, peerId, _start, transport, consume) => {
    const core = cores.indexOf(peerId as string);
    const busy = options.busy(core, elapsed());
    asked.push({ at: elapsed(), core, busy, assets: transport.assetUals.length });
    vi.setSystemTime(Date.now() + (busy ? options.answerMs ?? 0 : SECOND));
    pauseDue = busy;
    const refusal = busy ? 'BUSY' : options.missing?.(core) ? 'ASSET_MISSING' : undefined;
    const answer: ExactBatchFrame[] = refusal
      ? [{ kind: K.REFUSE, assetIndex: 255, sequence: 0, payload: encode(refusal) }]
      : [...transport.assetUals.flatMap((ual, index) => frames.get(ual)!(index)),
        { kind: K.BATCH_END, assetIndex: 255, sequence: transport.assetUals.length, payload: new Uint8Array() }];
    // A Core keeps at most two assets unacknowledged.
    let acks = 0, wake = () => {};
    return consume({ signal: new AbortController().signal, assetUals: transport.assetUals, windowSize: 2,
      next: async () => {
        while (answer[0]?.kind === K.META && answer[0].assetIndex >= acks + 2) await new Promise<void>((resolve) => { wake = resolve; });
        return answer.shift();
      },
      send: async () => { acks += 1; wake(); } } as never);
  });

  const agent = await DKGAgent.create({ name: 'BusyPeers', chainAdapter: chain });
  agents.push(agent);
  const internals = agent as unknown as VmRecoveryHostInternals & {
    router: unknown; subscribedContextGraphs: Map<string, unknown>; log: { info: (...args: unknown[]) => void };
  };
  internals.node = { peerId: '12D3KooWBusyPeersLocal', libp2p: { getConnections: () => cores.map((id) => ({ remotePeer: { toString: () => id } })) } };
  internals.router ??= {};
  internals.subscribedContextGraphs.set(CG, {
    subscribed: false, coreHosted: true, onChainId: contextGraphId.toString(), lastReconciledOrdinal: 0,
  });
  for (const id of cores) internals.peerCapabilityRegistry.observe(id, { source: 'identify-snapshot', protocols: [PROTOCOL_STORAGE_ACK] });
  internals.resolveCuratorPeerIdsForCg = async () => ({ peerIds: cores, curatorIsLocal: false, legacyTripleResolved: false });
  internals.ensurePeerConnected = async () => undefined;
  internals.waitForSyncProtocol = async () => true;
  internals.ensurePeerAdmittedForRecovery = async () => true;
  internals.getSyncReconcilerConnectionKey = () => 'connection';
  internals.vmReconcileRotationNow = () => elapsed();
  agent.canReadContextGraph = async () => true;
  agent.requireLocalCgMatchesOnChainSlot = async () => true;
  vi.spyOn(agent, 'getPeerProtocols').mockResolvedValue([EXACT_BATCH_STREAM_PROTOCOL]);
  vi.spyOn(agent, 'resolveRegisteredContextGraphAuthority')
    .mockResolvedValue({ kind: 'public', onChainId: contextGraphId.toString() } as never);
  const info = vi.spyOn(internals.log, 'info');
  /** Whether each finished pass asked for an immediate next one, which the node starts itself. */
  const passes = () => info.mock.calls.map(([, message]) => String(message))
    .filter((line) => line.startsWith('VM reconcile pass timing for')).map((line) => line.endsWith('continue=1'));
  /** A sweep a minute, with the passes that follow at once, until all assets are here or the time is over. */
  const runUntil = async (untilMs: number) => {
    let watermark = 0;
    while (elapsed() < untilMs && watermark < (options.assets ?? 1)) {
      const sweepAt = Date.now();
      watermark = (await agent.runVmReconcileForCg(CG, 'periodic')).watermarkAfter;
      while (passes().at(-1) === true && elapsed() < untilMs) {
        watermark = (await agent.runVmReconcileForCg(CG, 'live')).watermarkAfter;
      }
      if (watermark < (options.assets ?? 1)) vi.setSystemTime(Math.max(Date.now(), sweepAt + MINUTE));
    }
    return { storedAll: watermark === (options.assets ?? 1), at: elapsed() };
  };
  return { asked, runUntil, agent, contextGraphId };
}

/** Each busy peer is asked as if it were the only one. */
const before = () => vi.spyOn(VmRecoveryStreamSetbackPolicy.prototype, 'busyTurn').mockReturnValue(undefined);

it('goes to the next Core after one BUSY, and nothing waits behind the asset', async () => {
  const scenario = { cores: 4, assets: 8, answerMs: 10 * SECOND, busy: (core: number) => core === 0 };
  const now = await node(scenario);
  const after = await now.runUntil(10 * MINUTE);
  expect(after.storedAll).toBe(true);
  expect(now.asked.filter(({ core }) => core === 0)).toHaveLength(1);
  expect(now.asked[1]).toMatchObject({ busy: false, at: 10 * SECOND });
  expect(after.at).toBeLessThan(20 * SECOND);

  before();
  const earlier = await node(scenario);
  const then = await earlier.runUntil(10 * MINUTE);
  expect(earlier.asked.slice(0, 5).map(({ core, at }) => [core, at])).toEqual([[0, 0], [0, 12_000], [0, 27_000], [0, 47_000], [expect.any(Number), 57_000]]);
  expect(then.at).toBeGreaterThan(after.at + 40 * SECOND);
});

it.each([
  [2, 0], [2, 10 * SECOND], [3, 0], [4, 0], [4, 10 * SECOND], [8, 0], [8, 10 * SECOND],
])('asks %i Cores that all stay busy no more often than before (BUSY after %i ms)', async (cores, answerMs) => {
  const scenario = { cores, assets: 3, answerMs, busy: () => true };
  const now = await node(scenario);
  await now.runUntil(30 * MINUTE);
  before();
  const earlier = await node(scenario);
  await earlier.runUntil(30 * MINUTE);
  const cumulative = (asked: typeof now.asked, minute: number) => {
    const perCore = Array.from({ length: cores }, (_, core) => asked.filter((request) => request.at < minute * MINUTE && request.core === core).length);
    return { total: perCore.reduce((sum, count) => sum + count, 0), most: Math.max(...perCore) };
  };
  for (let minute = 1; minute <= 30; minute += 1) {
    const mine = cumulative(now.asked, minute), theirs = cumulative(earlier.asked, minute);
    // The first round reaches every Core, without a pause between two of them.
    expect(mine.total).toBeLessThanOrEqual(theirs.total + (minute < 5 ? 2 : 0));
    expect(mine.most).toBeLessThanOrEqual(theirs.most);
  }
});

it('asks the only Core exactly as before', async () => {
  const scenario = { cores: 1, assets: 2, answerMs: SECOND, busy: (_core: number, elapsedMs: number) => elapsedMs < 5 * MINUTE };
  const now = await node(scenario);
  await now.runUntil(20 * MINUTE);
  before();
  const earlier = await node(scenario);
  await earlier.runUntil(20 * MINUTE);
  expect(now.asked.length).toBeGreaterThan(8);
  expect(now.asked).toEqual(earlier.asked);
});

it('comes back to a Core that was busy once its hold-off is over', async () => {
  const n = await node({ cores: 4, assets: 1, busy: (core, elapsedMs) => core !== 0 || elapsedMs < SECOND });
  expect((await n.runUntil(20 * MINUTE)).storedAll).toBe(true);
  expect(n.asked.filter(({ core }) => core === 0).map(({ busy }) => busy)).toEqual([true, false]);
});

it('comes back to the only holder after the ordinary hold-off, once no other Core is left for the asset', async () => {
  const n = await node({ cores: 8, assets: 1, answerMs: 10 * SECOND, busy: (core, elapsedMs) => core === 0 && elapsedMs < SECOND,
    missing: (core) => core !== 0 });
  expect((await n.runUntil(20 * MINUTE)).storedAll).toBe(true);
  expect(new Set(n.asked.slice(1, 8).map(({ core }) => core)).size).toBe(7);
  // The first sweep after its answer; the hold-off for eight Cores would last 157 seconds.
  expect(n.asked.filter(({ core }) => core === 0).map(({ at }) => at)).toEqual([0, MINUTE]);
});

it('keeps asking busy Cores at the same pace when they stay busy for longer than half an hour', async () => {
  const scenario = { cores: 4, assets: 12, busy: () => true };
  const perMinute = (asked: ReadonlyArray<{ at: number }>) => Array.from({ length: 90 }, (_, minute) =>
    asked.filter(({ at }) => Math.floor(at / MINUTE) === minute).length);
  const now = await node(scenario);
  await now.runUntil(90 * MINUTE);
  before();
  const earlier = await node(scenario);
  await earlier.runUntil(90 * MINUTE);
  const [mine, theirs] = [perMinute(now.asked), perMinute(earlier.asked)];
  const late = (counts: number[]) => counts.slice(30).reduce((sum, count) => sum + count, 0);
  expect(late(mine)).toBeGreaterThan(0);
  expect(late(mine)).toBeLessThanOrEqual(late(theirs));
  // One round over the four Cores more or less, and not one for each of the twelve assets.
  expect(Math.max(...mine)).toBeLessThanOrEqual(Math.max(...theirs) + scenario.cores);
}, 120_000);

it('never takes a BUSY for an answer that the asset is missing', async () => {
  const missing = vi.spyOn(VmRecoveryMissingAssets.prototype, 'noteMissing');
  const n = await node({ cores: 4, assets: 1, answerMs: SECOND, busy: () => true });
  await n.runUntil(3 * 60 * MINUTE);
  expect(missing).not.toHaveBeenCalled();
  const rests = n.agent.createVmReconcileDeps(CG, 0, {
    kind: 'subscription', onChainId: n.contextGraphId.toString(), cursor: { watermark: 0, ahead: new Map() }, sub: {},
  } as never).restingOrdinals!(CG, n.contextGraphId)(0);
  expect(rests).toBe(false);
}, 60_000);

/** Core 0 alone has the assets and is busy until then; the others say that they do not have them. */
const onlyHolderBusy = (cores: number, untilMs: number, assets = 1) => ({ cores, assets, answerMs: SECOND,
  busy: (core: number, elapsedMs: number) => core === 0 && elapsedMs < untilMs, missing: (core: number) => core !== 0 });

it.each([
  [2, 70], [4, 70], [8, 70], [2, 180], [4, 180], [8, 180],
])('fetches an asset whose only holder among %i Cores was busy for %i minutes', async (cores, minutes) => {
  const n = await node(onlyHolderBusy(cores, minutes * MINUTE));
  const end = await n.runUntil(minutes * MINUTE + 20 * MINUTE);
  expect(end.storedAll).toBe(true);
  expect(n.asked.at(-1)).toMatchObject({ core: 0, busy: false });
}, 60_000);

it('asks a Core that is always busy a few times an hour, and one request serves all missing assets', async () => {
  const perHour = async (assets: number) => {
    const n = await node(onlyHolderBusy(4, Infinity, assets));
    await n.runUntil(26 * HOUR);
    const late = n.asked.filter(({ at }) => at >= 2 * HOUR);
    return { holder: late.filter(({ core }) => core === 0).length / 24, others: late.filter(({ core }) => core !== 0).length / 24 };
  };
  const one = await perHour(1), ten = await perHour(10);
  expect(one.holder).toBeLessThanOrEqual(4.5);
  expect(ten.holder).toBeLessThanOrEqual(6);
  // Seven rounds in a day.
  expect(one.others).toBeLessThanOrEqual(3 * 7 / 24);
  expect(ten.others).toBeLessThanOrEqual(10 * 3 * 7 / 24);
}, 120_000);

it('fetches an asset from the last of several busy Cores', async () => {
  const n = await node({ cores: 6, answerMs: SECOND, busy: (core, elapsedMs) => core < 5 && (core !== 4 || elapsedMs < 2 * HOUR),
    missing: (core) => core !== 4 });
  expect((await n.runUntil(2 * HOUR + 20 * MINUTE)).storedAll).toBe(true);
  // Each quarter of an hour at most one request to each of the busy ones.
  expect(n.asked.filter(({ at }) => at >= 75 * MINUTE && at < 105 * MINUTE).length).toBeLessThanOrEqual(2 * 5 + 1);
}, 60_000);

it('asks a busy holder first in a pass that an operator starts during the pause', async () => {
  const n = await node(onlyHolderBusy(4, 80 * MINUTE));
  // The holder said BUSY a few minutes ago, and its next turn has not come.
  await n.runUntil(83 * MINUTE);
  const holder = n.asked.filter(({ core }) => core === 0).at(-1)!;
  expect(holder.busy).toBe(true);
  expect((await n.agent.runVmReconcileForCg(CG, 'periodic')).watermarkAfter).toBe(0);
  expect((await n.agent.runVmReconcileForCg(CG, 'manual')).watermarkAfter).toBe(1);
  expect(n.asked.at(-1)).toMatchObject({ core: 0, busy: false });
}, 60_000);
