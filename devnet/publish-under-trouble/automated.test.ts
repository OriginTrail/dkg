// SPDX-License-Identifier: Apache-2.0
/**
 * Publishing when something goes wrong, on real nodes, a real chain and real
 * stores. What must hold through all of it: an asset gets onto the chain with
 * one transaction, never none and never two, and the node that published it
 * says so in the end without being asked again.
 *
 *   1. A graph of somebody else: the first write into it, read by its owner.
 *   2. The publish queue: jobs finish; a first publish registers its graph
 *      once; a cancelled job never reaches the chain; a restart loses no job
 *      and sends none twice; empty wallets make jobs wait and spend no try.
 *   3. A transaction that is mined late, or while its node is down after kill -9.
 *   4. Cores whose Blazegraph stops answering, and a publisher whose own
 *      Blazegraph stops when its transaction is mined.
 *   5. All assets of the parts above, counted once more at the end.
 *
 * Counts come from the chain's blocks, failed transactions included, not from
 * what a node says. Parts 2 and 3 run on a seventh node of their own, which
 * stays until the end: a second transaction would come from it.
 *
 * Preconditions and the run command: see vitest.config.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type TestContext } from 'vitest';
import { detectDevnet, setEth, fundTrac, sleep, type DevnetNode, type DevnetState } from '../_bootstrap/harness';
import { readNodePids } from '../_bootstrap/node-lifecycle';
import {
  Blazegraph, Chain, MAX_RETRIES, NEVER, ONCE, PATHS, TemporaryNode,
  api, createGraph, enqueue, jobOf, logSince, logSize, publish, refusedForFunds, says, shareAsset, shareAssets,
  subscribe, until, untilFinalized, untilPublished, untilRead, watchStatus,
  type Answer, type Asset, type ChainRecord, type Graph, type JobView,
} from './trouble-devnet';

/** For so long the node goes on taking a wallet it has just emptied for a funded one (PUBLISHER_FUNDING_CACHE_TTL_MS). */
const BALANCE_CACHE_MS = 15_000;
/** The shortest time a refused wallet is left alone (WALLET_FUNDING_COOLDOWN_BASE_MS). */
const WALLET_COOLDOWN_MS = 30_000;
/** A node looks after its open publishes about 45 s after a start and every 60 s from then on; this is two turns and some room. */
const BY_ITSELF_MS = 200_000;
/** From the last count of a test to the last count of all: every node has looked after its open publishes once more. */
const ONE_MORE_TURN_MS = 75_000;
/** Longer than a store read may take (30 s), so that reads fail during the pause and are not only slow. */
const STORE_PAUSE_MS = 35_000;

let state: DevnetState;
let chain: Chain;
let blazegraph: Blazegraph | string;
let temporary: TemporaryNode | undefined;
/** What the chain must show of every asset at the end, by name. */
const expected = new Map<string, { asset: Asset; record: ChainRecord }>();
let firstBlock = 0;
let lastCount = 0;

beforeAll(async () => {
  const found = await detectDevnet();
  if (!found) throw new Error('No devnet runs here. Start one: DEVNET_ENABLE_PUBLISHER=1 ./scripts/devnet.sh start 6');
  state = found;
  chain = await Chain.open(state);
  firstBlock = await chain.block();
  blazegraph = await Blazegraph.find(state.nodes[3]!);
});

// Whatever a test left behind, the next one has blocks and stores again. The chain comes first: without blocks every node of the devnet stands still.
const putBack = async (): Promise<void> => {
  try {
    if (chain?.paused) await chain.resume();
  } finally {
    if (blazegraph instanceof Blazegraph && blazegraph.paused) await blazegraph.resume();
  }
};
afterEach(putBack);
afterAll(async () => {
  try { await putBack(); } finally { await temporary?.remove(); }
});

/** Each asset is on the chain exactly once, or not at all when it is in `never`. */
async function expectOnChain(from: number, once: Asset[], never: Asset[] = []): Promise<void> {
  const wanted = Object.fromEntries([...once.map((asset) => [asset.name, ONCE]), ...never.map((asset) => [asset.name, NEVER])]);
  for (const asset of [...once, ...never]) expected.set(asset.name, { asset, record: wanted[asset.name] });
  lastCount = Date.now();
  expect(await chain.records([...once, ...never], from), 'the assets and their transactions in the blocks since the test began').toEqual(wanted);
}

const confirmed = (answer: Answer): boolean => answer.status === 200 && answer.json.status === 'confirmed';

describe('1. a public graph of somebody else', () => {
  it('takes the first write of a node that does not own it, and the owner reads that', async () => {
    // Plain names, and nobody else writes first: the writer has only the chain to learn the graph from.
    const pairs = [{ owner: state.nodes[1]!, writer: state.nodes[5]! }, { owner: state.nodes[2]!, writer: state.nodes[3]! }];
    const from = await chain.block();
    const graphs: Graph[] = [];
    for (const { owner } of pairs) graphs.push(await createGraph(owner, `first-write-${owner.num}`, true));
    const written = await Promise.all(pairs.map(async ({ owner, writer }, i) => {
      await subscribe(writer, graphs[i]!);
      const asset = await shareAsset(writer, graphs[i]!, `from-${writer.num}`, 120_000);
      await untilRead(owner, asset, 'shared-working-memory', 120_000);
      return asset;
    }));
    await expectOnChain(from, [], written); // shared, and never published
  });
});

describe('2 and 3. a node of our own publishes', () => {
  let own: TemporaryNode;
  let node: DevnetNode;
  let graph: Graph;

  beforeAll(async () => {
    own = temporary = new TemporaryNode(state);
    await own.add();
    node = own.node;
    // One wallet for the queue, so its jobs run one after another, and not the primary one, which registers graphs.
    const queueWallets = await own.useQueueWallets(1);
    // With mining off a node must not wait for an approval it sends before the publish.
    await chain.allow([...node.opWallets.map((wallet) => wallet.address), ...queueWallets]);
    graph = await createGraph(node, 'own', true);
  });
  beforeEach(async () => { await own.startIfDown(); });

  it('finishes queued publishes, each with one transaction', async () => {
    const from = await chain.block();
    const assets = await shareAssets(node, graph, ['queued-1', 'queued-2', 'queued-3']);
    for (const asset of assets) await enqueue(node, asset);
    await untilFinalized(node, assets, 120_000);
    for (const asset of assets) await untilRead(node, asset, 'verifiable-memory', 30_000);
    await expectOnChain(from, assets);
  });

  it('registers a graph once when its first two publishes come together', async () => {
    const from = await chain.block();
    const fresh = await createGraph(node, 'not-registered', false);
    const [queued, direct] = await shareAssets(node, fresh, ['queued', 'direct']) as [Asset, Asset];
    expect(await chain.registrations(fresh), 'registrations before the first publish').toBe(0);
    const [, answer] = await Promise.all([enqueue(node, queued), publish(node, direct)]);
    expect(confirmed(answer), `the direct publish: ${says(answer)}`).toBe(true);
    await untilFinalized(node, [queued], 120_000);
    expect(await chain.registrations(fresh), 'registrations of the graph').toBe(1);
    await expectOnChain(from, [queued, direct]);
  });

  it('loses no job in a restart, sends none twice, and never sends a cancelled one', async () => {
    const from = await chain.block();
    const assets = await shareAssets(node, graph, ['restart-1', 'restart-2', 'cancelled', 'restart-3']);
    const [first, second, cancelled, last] = assets as [Asset, Asset, Asset, Asset];
    // The queue has one wallet and no block is made: the first job keeps the wallet busy and the others wait.
    await chain.pause();
    for (const asset of assets) await enqueue(node, asset);
    const sent = await until('the first job sends its transaction', 60_000, async () => (await chain.waiting(first))[0]);
    const waiting = await jobOf(node, cancelled);
    expect(waiting.status, `the job to cancel still waits: ${waiting.text}`).toBe('accepted');
    const answer = await api(node, 'POST', '/api/publisher/cancel', { jobId: cancelled.jobId });
    expect(answer.status, `cancel: ${says(answer)}`).toBe(200);

    await own.stop();
    await chain.resume();
    // Nothing else can have finished: the node was stopped before the first block.
    await until('the first transaction is mined while the node is down', 30_000, async () => (await chain.records([first], from))[first.name]!.created === 1, () => `sent as ${sent}`);
    await own.start();

    await untilFinalized(node, [first, second, last], 240_000);
    const gone = await api(node, 'GET', `/api/publisher/job?id=${encodeURIComponent(cancelled.jobId!)}`);
    expect(gone.status, `the cancelled job after the restart: ${says(gone)}`).toBe(404);
    await expectOnChain(from, [first, second, last], [cancelled]);
  });

  it('holds back only the publishes that need the primary wallet when that one has no gas', async () => {
    // The queue has one wallet: if that one is left alone as well, nobody can take the other job.
    const from = await chain.block();
    const fresh = await createGraph(node, 'primary-empty', false);
    const needsPrimary = await shareAsset(node, fresh, 'first');
    const other = await shareAsset(node, graph, 'meanwhile');

    await setEth(state, own.primary, '0');
    await enqueue(node, needsPrimary);
    let job: JobView | undefined;
    const refusal = await until('the registration is refused', 90_000, async () => {
      job = await jobOf(node, needsPrimary);
      return job.status === 'failed' && job;
    }, () => job?.text ?? '', 200);
    expect(refusal.failure, 'why the first publish waits').toMatch(/^insufficient_funds/);
    expect(own.refusedForGas, 'refusals by the chain for a sender without gas').toBeGreaterThan(0);

    const [done] = await untilFinalized(node, [await enqueue(node, other)], 120_000);
    expect(done!.claimedAt! - refusal.failedAt!, 'the funded wallet took the other job before a refused wallet\'s wait was over (ms)').toBeLessThan(WALLET_COOLDOWN_MS - 5_000);
    const held = await jobOf(node, needsPrimary);
    expect([held.ended, held.retryCount, await chain.registrations(fresh)], `ended, tries, registrations while it waits: ${held.text}`).toEqual([false, 0, 0]);

    await setEth(state, own.primary);
    await untilFinalized(node, [needsPrimary], 240_000);
    expect(await chain.registrations(fresh), 'registrations of the graph').toBe(1);
    await expectOnChain(from, [needsPrimary, other]);
  });

  it('keeps queued publishes waiting while the wallets have no TRAC, and finishes them after a top-up', async () => {
    // Every wallet refuses the job once, a few seconds apart, and is then left alone. So there are more wallets than tries.
    const wallets = await own.useQueueWallets(MAX_RETRIES + 2);
    const from = await chain.block();
    const [before, ...assets] = await shareAssets(node, graph, ['funded', 'no-trac-1', 'no-trac-2', 'no-trac-3']) as [Asset, Asset, Asset, Asset];
    await untilFinalized(node, [await enqueue(node, before)], 120_000); // these wallets can publish

    for (const wallet of wallets) await fundTrac(state, wallet, 0n);
    await sleep(BALANCE_CACHE_MS + 1_000);
    const [first, ...others] = assets as [Asset, ...Asset[]];
    await enqueue(node, first);
    let refused = 0;
    let job: JobView | undefined;
    await until(`more than ${MAX_RETRIES} refusals of one job`, 150_000, async () => {
      [refused, job] = [await refusedForFunds(node, first), await jobOf(node, first)];
      if (job.ended) throw new Error(`the job ended after ${refused} refusals: ${job.text}`);
      return refused > MAX_RETRIES;
    }, () => `${refused} refusals, ${job?.text}`);
    for (const asset of others) await enqueue(node, asset);
    await sleep(3_000);
    const jobs = await Promise.all(assets.map((asset) => jobOf(node, asset)));
    const text = jobs.map((entry) => entry.text).join('; ');
    expect(jobs.map((entry) => entry.ended || entry.status === 'finalized'), `all wait: ${text}`).toEqual([false, false, false]);
    expect(jobs.map((entry) => entry.retryCount), `tries used up while nobody can pay: ${text}`).toEqual([0, 0, 0]);
    await expectOnChain(from, [before], assets);

    for (const wallet of wallets) await fundTrac(state, wallet, 100_000n * 10n ** 18n);
    await untilFinalized(node, assets, 240_000);
    await expectOnChain(from, [before, ...assets]);
  });

  /** With mining off: 504 with the hash of the one transaction that waits for a block. */
  async function publishTooLate(asset: Asset): Promise<string> {
    let answer = await publish(node, asset, 120_000);
    // No transaction yet: the round of confirmations by the Cores failed. That is not what is tested here.
    for (let i = 0; i < 2 && answer.status !== 504 && !(await chain.waiting(asset)).length; i += 1) {
      await sleep(3_000);
      answer = await publish(node, asset, 120_000);
    }
    expect([answer.status, answer.json.code], says(answer)).toEqual([504, 'TIMEOUT']);
    expect(await chain.waiting(asset), 'the transactions that wait for a block, and the hash in the answer').toEqual([answer.json.txHash]);
    return answer.json.txHash;
  }

  /** Once it is mined: a repeat names the first transaction, or says that there is nothing left to publish because it is recorded. */
  async function repeatOnceMined(asset: Asset, hash: string): Promise<void> {
    const answer = await publish(node, asset);
    if (confirmed(answer)) expect(answer.json.txHash, says(answer)).toBe(hash);
    else {
      expect([answer.status, answer.json.code], says(answer)).toEqual([409, 'PUBLISH_NOT_FULL_SHARE']);
      await untilPublished(node, asset, 1_000);
    }
  }

  it('sends nothing twice when a transaction is mined late, and records the asset by itself', async () => {
    const from = await chain.block();
    const [repeated, left] = await shareAssets(node, graph, ['late-repeated', 'late-left']) as [Asset, Asset];
    await chain.pause();
    const [hash, leftHash] = await Promise.all([publishTooLate(repeated), publishTooLate(left)]);
    const again = await publish(node, repeated, 120_000);
    expect([again.status, again.json.txHash], `published again while it is open: ${says(again)}`).toEqual([504, hash]);
    expect(await chain.waiting(repeated), 'its open transactions after the repeat').toEqual([hash]);
    await chain.resume();
    await until('both transactions are mined', 30_000, async () => await chain.succeeded(hash) && await chain.succeeded(leftHash));
    await repeatOnceMined(repeated, hash);
    await untilPublished(node, repeated, 30_000);
    await untilPublished(node, left, BY_ITSELF_MS);
    await repeatOnceMined(left, leftHash);
    await expectOnChain(from, [repeated, left]);
  });

  it('records a publish by itself after kill -9 between sending and confirmation', async () => {
    const from = await chain.block();
    const [answered, cutOff] = await shareAssets(node, graph, ['killed-answered', 'killed-cut-off']) as [Asset, Asset];
    await chain.pause();
    await publishTooLate(answered);
    const request = publish(node, cutOff);
    await until('the second publish sends its transaction', 60_000, async () => (await chain.waiting(cutOff)).length === 1, undefined, 200);
    await own.kill();
    expect((await request).status, 'the publish that was under way got no answer').toBe(0);
    // A node may replace a waiting transaction by one that pays more; the one that waits now is the one that is mined.
    const hashes = [(await chain.waiting(answered))[0]!, (await chain.waiting(cutOff))[0]!];
    await chain.resume();
    await until('both transactions are mined while the node is down', 30_000, async () => await chain.succeeded(hashes[0]!) && await chain.succeeded(hashes[1]!));
    await own.start();
    await Promise.all([answered, cutOff].map((asset) => untilPublished(node, asset, BY_ITSELF_MS)));
    await repeatOnceMined(cutOff, hashes[1]!);
    for (const asset of [answered, cutOff]) await untilRead(node, asset, 'verifiable-memory', 30_000);
    await expectOnChain(from, [answered, cutOff]);
  });
});

describe('4. Blazegraph stops answering', () => {
  /** Nodes 3 and 4 share the devnet's Blazegraph container. Without it a test here has not run, and must not look as if it had. */
  function needsBlazegraph(ctx: TestContext): Blazegraph {
    if (blazegraph instanceof Blazegraph) return blazegraph;
    if (process.env.DKG_REQUIRE_ALL_STORES === '1') throw new Error(`DKG_REQUIRE_ALL_STORES=1, but ${blazegraph}`);
    console.warn(`NOT RUN: ${ctx.task.name}: ${blazegraph}`);
    return ctx.skip(`NOT RUN: ${blazegraph}`);
  }

  it('two Cores with a silent store decline, stay up, and hold every asset afterwards without a restart', async (ctx) => {
    const store = needsBlazegraph(ctx);
    const [publisher, ...cores] = [state.nodes[1]!, state.nodes[3]!, state.nodes[4]!] as const;
    expect(await chain.confirmationsNeeded(), 'the confirmations a publish needs; two of the four Cores are not enough').toBe(3);
    const graph = await createGraph(publisher, 'silent-cores', true);
    await Promise.all(cores.map((core) => subscribe(core, graph)));
    const from = await chain.block();
    const [warm, during] = await shareAssets(publisher, graph, ['before', 'during']) as [Asset, Asset];
    const ordinary = await publish(publisher, warm);
    expect(confirmed(ordinary), `an ordinary publish before the pause: ${says(ordinary)}`).toBe(true);
    await Promise.all(cores.map((core) => untilRead(core, warm, 'verifiable-memory', 180_000))); // these Cores can show a published asset

    const logs = cores.map(logSize);
    const pids = cores.map((core) => readNodePids(PATHS, core.num));
    const watch = watchStatus(cores);
    let answer: Answer;
    let status: Awaited<ReturnType<typeof watch.stop>>;
    try {
      await store.pause();
      const paused = Date.now();
      await store.mustBeSilent();
      const publishing = publish(publisher, during);
      for (const [i, core] of cores.entries()) {
        await until(`node${core.num} declines to confirm`, 75_000, async () => logSince(core, logs[i]!, /StorageACK declined: code=CORE_TEMPORARILY_UNAVAILABLE/).length > 0,
          () => logSince(core, logs[i]!, /StorageACK/).at(-1)?.slice(0, 400) ?? 'no word on a confirmation');
      }
      await sleep(Math.max(0, paused + STORE_PAUSE_MS - Date.now()));
      expect([...await chain.waiting(during), (await chain.records([during], from))[during.name]], 'its transactions while two of four Cores can\'t confirm').toEqual([NEVER]);
      await store.resume();
      answer = await publishing;
    } finally {
      status = await watch.stop();
      await putBack();
    }
    expect(status.asked, 'asks for the status of nodes 3 and 4').toBeGreaterThan(20);
    expect(status.missed, `asks without an answer within 5 s, of ${status.asked}`).toEqual([]);
    // The round of confirmations may outlive the pause. When it doesn't, the answer says who could not confirm, and the same publish works now.
    if (!confirmed(answer)) {
      expect(says(answer), 'why the publish failed').toMatch(/CORE_TEMPORARILY_UNAVAILABLE/);
      answer = await publish(publisher, during);
    }
    expect(confirmed(answer), `the publish once the stores are back: ${says(answer)}`).toBe(true);
    const after = await shareAsset(publisher, graph, 'after');
    answer = await publish(publisher, after);
    expect(confirmed(answer), `a new publish once the stores are back: ${says(answer)}`).toBe(true);
    await Promise.all(cores.flatMap((core) => [during, after].map((asset) => untilRead(core, asset, 'verifiable-memory', 180_000))));
    expect(cores.map((core) => readNodePids(PATHS, core.num)), 'the processes of nodes 3 and 4: no restart').toEqual(pids);
    await expectOnChain(from, [warm, during, after]);
  });

  it('a publisher whose store falls silent when its transaction is mined records the asset by itself', async (ctx) => {
    const store = needsBlazegraph(ctx);
    const [reader, publisher] = [state.nodes[1]!, state.nodes[3]!];
    const graph = await createGraph(reader, 'silent-publisher', true);
    await subscribe(publisher, graph);
    const from = await chain.block();
    const asset = await shareAsset(publisher, graph, 'mined');
    const pids = readNodePids(PATHS, publisher.num);
    const wallets = publisher.opWallets.map((wallet) => wallet.address);
    const watch = watchStatus([publisher]);
    let answer: Answer;
    let status: Awaited<ReturnType<typeof watch.stop>>;
    try {
      await chain.pause();
      const publishing = publish(publisher, asset);
      const hash = await until('node3 sends its transaction', 90_000, async () => {
        const [sent] = await chain.waiting(asset);
        if (!sent) await chain.mineApprovalOf(wallets);
        return sent;
      }, undefined, 200);
      // The store first, then the block: the node learns of the block when it can't write any more.
      await store.pause();
      await chain.resume();
      await store.mustBeSilent();
      await until('the transaction is mined', 20_000, () => chain.succeeded(hash));
      // The request ends while the store is still silent. If it could outlive the pause, it might record the asset itself.
      [answer] = await Promise.all([publishing, sleep(STORE_PAUSE_MS)]);
      await store.resume();
    } finally {
      status = await watch.stop();
      await putBack();
    }
    expect([answer.status > 0, confirmed(answer)], `node3 answered the publish, and not with "confirmed", while it could not write: ${says(answer)}`).toEqual([true, false]);
    expect(status.asked, 'asks for node3\'s status').toBeGreaterThan(10);
    expect(status.missed, `asks without an answer within 5 s, of ${status.asked}`).toEqual([]);
    await untilPublished(publisher, asset, BY_ITSELF_MS);
    await Promise.all([publisher, reader].map((node) => untilRead(node, asset, 'verifiable-memory', 180_000)));
    expect(readNodePids(PATHS, publisher.num), 'node3\'s processes: no restart').toEqual(pids);
    await expectOnChain(from, [asset]);
  });
});

describe('5. at the end', () => {
  it('no asset got a second transaction later, and none waits for a block', async () => {
    expect(expected.size, 'assets that the tests above counted').toBeGreaterThan(0);
    if (temporary) {
      expect(temporary.node, 'the temporary node was added; without it nobody can say what it would have sent').toBeDefined();
      // A test above that failed can have left it off, and a node that is off sends nothing: its turn begins with this start.
      if (await temporary.startIfDown()) lastCount = Date.now();
    }
    await sleep(Math.max(0, lastCount + ONE_MORE_TURN_MS - Date.now()));
    if (temporary) expect(await temporary.isDown(), 'the temporary node is down after its last turn, so what it would have sent is not known').toBe(false);
    const all = [...expected.values()];
    const assets = all.map(({ asset }) => asset);
    // First those that wait, then the blocks: one that is mined in between is counted.
    const waiting = await Promise.all(assets.map(async (asset) => ({ name: asset.name, hashes: await chain.waiting(asset) })));
    expect(waiting.filter(({ hashes }) => hashes.length), 'assets with a transaction that waits for a block').toEqual([]);
    expect(await chain.records(assets, firstBlock), 'every asset of this run and its transactions').toEqual(Object.fromEntries(all.map(({ asset, record }) => [asset.name, record])));
  });
});
