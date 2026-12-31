import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { getSyncCheckpointKey } from '../src/sync/checkpoint/state.js';
import { createGraphScopedDurableManifestPlan } from '../src/sync/durable-integrity.js';
import { DurableGraphSettlementGuard } from '../src/sync/requester/durable-prefix-proof.js';
import { proveOwnHeldAssets } from '../src/sync/requester/own-held-assets.js';
import type { DurableRecoveryRunOptions } from '../src/sync/durable-recovery-runner.js';
import { asset, CG, createRequesterHarness, PEER, rowsOf, servingPeer, type AssetFixture } from './_helpers/durable-recovery-store.js';
import { openStoreCalls } from './_helpers/open-store-calls.js';

// A graph this node holds, on a store that answers so slowly that one check cannot read all of it.
const MINUTE = 60_000;
const graph = (count: number) => Array.from({ length: count }, (_, index) => asset(index + 1));
const immediate = setImmediate;
const nextTurn = () => new Promise<void>(resolve => { immediate(resolve); });

/** What the real store has not answered yet: the simulated time waits for it. */
let open: () => number = () => 0;

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

/** Lets the simulated time run until the work has ended. */
async function finished<T>(work: Promise<T>): Promise<T> {
  let done = false;
  work.then(() => { done = true; }, () => { done = true; });
  for (;;) {
    await nextTurn(); await nextTurn();
    if (done) return work;
    if (open() === 0 && vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
  }
}

async function heldOnSlowStore(assets: AssetFixture[], contentReadMs: (sparql: string) => number) {
  const raw = new OxigraphStore();
  open = openStoreCalls(raw);
  let slow = false, contentReads = 0;
  const store = new Proxy(raw, { get(target, key) {
    const value: unknown = Reflect.get(target, key, target);
    if (key === 'query') return async (...args: Parameters<OxigraphStore['query']>) => {
      if (slow && args[1]?.source === 'agent.durableSync.heldAssetContent') {
        contentReads += 1;
        await new Promise(resolve => { setTimeout(resolve, contentReadMs(args[0])); });
      }
      return target.query(...args);
    };
    return typeof value === 'function' ? value.bind(target) as unknown : value;
  } });
  const peer = servingPeer(assets);
  const core = createRequesterHarness(peer, { storage: { store }, keepHeldCopy: true });
  const lifetime = core.start();
  expect((await finished(lifetime.recover())).outcome).toBe('terminal');
  slow = true;
  const recover = async (options?: DurableRecoveryRunOptions) => {
    // The transfer has no earlier position to go on from, as with a peer that was connected anew.
    lifetime.checkpointStore.delete(getSyncCheckpointKey(PEER, CG, false, 'data'));
    const before = { ...peer.served }, reads = contentReads;
    const result = await finished(lifetime.recover(options));
    return { outcome: result.outcome, slices: result.slices, contentReads: contentReads - reads,
      rows: peer.served.dataRows - before.dataRows, exactRows: peer.served.exactDataRows - before.exactDataRows };
  };
  return { core, peer, recover, raw, lifetime };
}

describe('recovery of a held graph on a slow store', () => {
  it('goes on with the check where it stopped, and fetches nothing', async () => {
    const { recover } = await heldOnSlowStore(graph(12), () => 4_000);
    const first = await recover();
    expect(first).toMatchObject({ outcome: 'terminal', rows: 0 });
    expect(first.slices).toBeGreaterThan(1);
    // Nothing was written since: the next recovery has nothing to read again.
    expect(await recover()).toEqual({ outcome: 'terminal', slices: 1, contentReads: 0, rows: 0, exactRows: 0 });
    // After an hour the content is read once more.
    await vi.advanceTimersByTimeAsync(61 * MINUTE);
    expect(await recover()).toMatchObject({ outcome: 'terminal', contentReads: first.contentReads, rows: 0 });
  });

  it('fetches what is missing or changed at once, and only that', async () => {
    const assets = graph(12);
    const { peer, recover } = await heldOnSlowStore(assets, () => 4_000);
    const changed = asset(5, '2'), added = asset(13);
    peer.publish([...assets.map(held => (held.ual === changed.ual ? changed : held)), added]);
    expect(await recover()).toMatchObject({ outcome: 'terminal', rows: rowsOf([changed, added]), exactRows: rowsOf([changed, added]) });
  });

  it('checks on after it fetched many missing assets, instead of fetching the graph', async () => {
    const assets = graph(6), added = graph(18).slice(6);
    const { peer, recover } = await heldOnSlowStore(assets, () => 4_000);
    peer.publish([...assets, ...added]);
    expect(await recover()).toMatchObject({ outcome: 'terminal', rows: rowsOf(added), exactRows: rowsOf(added) });
  });

  it('finds content that was lost after it was checked', async () => {
    const assets = graph(12);
    const { core, recover } = await heldOnSlowStore(assets, () => 4_000);
    await recover();
    await core.store.dropGraph(assets[6]!.graph);
    const next = await recover();
    expect(next).toMatchObject({ outcome: 'terminal', rows: rowsOf([assets[6]!]), exactRows: rowsOf([assets[6]!]) });
  });

  it('waits longer after each full download that found nothing to store', async () => {
    const assets = graph(6), unreadable = assets[2]!;
    const { peer, core, recover } = await heldOnSlowStore(assets, sparql => (sparql.includes(unreadable.graph) ? 10 * MINUTE : 100));
    const stored = core.writes.length;
    // The check cannot end, so the graph is fetched: once.
    const first = await recover();
    expect(first).toMatchObject({ outcome: 'terminal', rows: rowsOf(assets) });
    expect(core.writes.length - stored).toBe(assets.length);
    for (const wait of [15, 30, 60, 60]) {
      await vi.advanceTimersByTimeAsync((wait - 2) * MINUTE);
      expect(await recover()).toMatchObject({ outcome: 'no-progress', rows: 0 });
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(await recover()).toMatchObject({ outcome: 'terminal', rows: rowsOf(assets) });
    }
    // What is known to be missing doesn't wait.
    const added = asset(7);
    peer.publish([...assets, added]);
    expect(await recover()).toMatchObject({ rows: rowsOf([added]), exactRows: rowsOf([added]) });
  });

  it('downloads once while no proof is possible, and again as soon as the graph has something new', async () => {
    const assets = graph(6);
    const { peer, core, recover } = await heldOnSlowStore(assets, () => 100);
    // A write of one asset whose outcome is unknown.
    const update = vi.spyOn(OxigraphStore.prototype, 'update').mockRejectedValueOnce(
      Object.assign(new Error('timed out'), { code: 'STORE_OPERATION_TIMEOUT', outcome: 'indeterminate' }));
    await expect(core.store.update!(`INSERT DATA { GRAPH <${assets[1]!.graph}> { <urn:a> <urn:b> "c" } }`,
      { writtenGraphs: [assets[1]!.graph] })).rejects.toThrow('timed out');
    update.mockRestore();
    expect(await recover()).toMatchObject({ outcome: 'terminal', rows: rowsOf(assets) });
    expect(await recover()).toMatchObject({ outcome: 'no-progress', rows: 0 });
    const next = [...assets, asset(7)];
    peer.publish(next);
    expect((await recover()).rows).toBeGreaterThanOrEqual(rowsOf([asset(7)]));
    expect(core.writes).toContain(asset(7).ual);
  });

  it('fetches lost content at once when the chain does not confirm the held assets, also during the wait', async () => {
    const assets = graph(8), lost = assets[3]!;
    const { core, recover, raw } = await heldOnSlowStore(assets, () => 5);
    // A check without a result, and the download that finds everything stored: now a wait runs.
    core.failHoldingsReads(true);
    expect(await recover()).toMatchObject({ outcome: 'terminal', rows: rowsOf(assets) });
    core.failHoldingsReads(false);
    await core.store.dropGraph(lost.graph);
    core.limitChainAnswersPerRound(2);
    expect(await recover()).toMatchObject({ outcome: 'terminal', rows: rowsOf(assets) });
    expect(await raw.countQuads(lost.graph)).toBe(lost.payload.length);
  });

  it('downloads the graph once when content is lost and the check of the rest does not end', async () => {
    const assets = graph(60);
    const { raw, recover } = await heldOnSlowStore(assets, () => 1_000);
    const lost = assets.filter((_, index) => index % 2 === 1);
    for (const { graph: uri } of lost) await raw.dropGraph(uri);
    const from = Date.now();
    expect(await recover()).toMatchObject({ outcome: 'terminal', rows: rowsOf(assets), exactRows: 0 });
    expect(Date.now() - from).toBeLessThan(35_000);
    for (const { graph: uri, payload } of lost) expect(await raw.countQuads(uri)).toBe(payload.length);
    // Then the check goes on where it stopped, as always.
    expect(await recover()).toMatchObject({ outcome: 'terminal', rows: 0 });
  });

  it('answers a caller that waits as soon as before, with a full download when the check does not end', async () => {
    const assets = graph(60);
    const { recover, lifetime } = await heldOnSlowStore(assets, () => 1_000);
    const complete = { outcome: 'terminal', slices: 1, rows: rowsOf(assets) };
    for (let call = 0; call < 3; call += 1) {
      const from = Date.now();
      // The second and third call come during the wait after the download before.
      expect(await recover({ callerWaits: true })).toMatchObject(complete);
      expect(Date.now() - from).toBeLessThan(35_000);
    }
    // Without such a caller the check goes on, and nothing is fetched.
    expect(await recover()).toMatchObject({ outcome: 'terminal', rows: 0 });
    // A caller that joins a recovery in the middle of its check does not wait for all of it.
    await vi.advanceTimersByTimeAsync(61 * MINUTE);
    lifetime.checkpointStore.delete(getSyncCheckpointKey(PEER, CG, false, 'data'));
    const from = Date.now(), running = lifetime.recover();
    await vi.advanceTimersByTimeAsync(5_000);
    const joined = lifetime.recover({ callerWaits: true });
    expect((await finished(joined)).outcome).toBe('terminal');
    expect(await running).toBe(await joined);
    expect(Date.now() - from).toBeLessThan(95_000);
  });

  it('gives a caller that joins during the wait a complete answer', async () => {
    const assets = graph(6), unreadable = assets[2]!;
    const { peer, recover, lifetime } = await heldOnSlowStore(assets, sparql => (sparql.includes(unreadable.graph) ? 10 * MINUTE : 100));
    expect(await recover()).toMatchObject({ outcome: 'terminal' });
    lifetime.checkpointStore.delete(getSyncCheckpointKey(PEER, CG, false, 'data'));
    const before = peer.served.dataRows, running = lifetime.recover();
    await vi.advanceTimersByTimeAsync(1_000);
    const joined = await finished(lifetime.recover({ callerWaits: true }));
    expect(joined).toMatchObject({ outcome: 'terminal', result: { complete: true } });
    expect(await running).toBe(joined);
    expect(peer.served.dataRows - before).toBe(rowsOf(assets));
    // The next recovery that nobody waits for leaves the graph as it is again.
    expect(await recover()).toMatchObject({ outcome: 'no-progress', rows: 0 });
  });

  it.each([['only own assets', false], ['one that another kept context graph owns', true]])(
    'ends a brief check in time, names what is left and reads that next (%s)', async (_case, keepsNotes) => {
      const assets = graph(13), notes = `${CG}/notes`;
      const { core } = await heldOnSlowStore(assets, () => 1_000);
      const plan = createGraphScopedDurableManifestPlan(assets.flatMap(({ meta }) => meta), CG)!;
      const last = plan.descriptors.at(-1)!;
      const manifest = keepsNotes ? { ...plan, descriptors: [...plan.descriptors.slice(0, -1),
        { ...last, assertionGraph: last.assertionGraph.replace(CG, notes) }] } : plan;
      const own = manifest.descriptors.slice(0, keepsNotes ? -1 : undefined).map(({ ual }) => ual);
      const settlement = new DurableGraphSettlementGuard(() => {}, { assertOwnership: () => {},
        prove: proveOwnHeldAssets(core.heldStore()!.prove, id => id === CG || (keepsNotes && id === notes)) });
      const check = async () => {
        const proof = (await finished(settlement.proveHoldings(manifest, undefined, true)))!;
        settlement.close();
        return { held: manifest.descriptors.filter(({ ual }) => proof.held.has(ual)).length, unfinished: proof.unfinished };
      };
      const from = Date.now(), first = await check();
      expect(Date.now() - from).toBeLessThan(35_000);
      const read = first.unfinished!.contentReads;
      expect(read).toBeGreaterThan(own.length / 2);
      expect(first).toEqual({ held: read + (keepsNotes ? 1 : 0), unfinished: { assets: new Set(own.slice(read)), contentReads: read, lostContent: false } });
      expect(read).toBeLessThan(own.length);
      expect(await check()).toEqual({ held: 13, unfinished: undefined });
    });
});
