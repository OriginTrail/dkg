import { describe, expect, it, vi } from 'vitest';
import { ChainRpcTransportError } from '@origintrail-official/dkg-chain';
import {
  OxigraphStore, SparqlHttpResponseError, StoreOperationTimeoutError, StoreReadTransportFailure, StoreSchedulerBusyError,
} from '@origintrail-official/dkg-storage';
import {
  AsyncLiftJobConflictError, TripleStoreAsyncLiftPublisher, readOpenQueuedTransactions, refuseBesideQueuedTransaction,
  type AsyncLiftPublisherConfig,
} from '../src/index.js';
import { CONTROL_STATUS, DEFAULT_WALLET_LOCK_GRAPH_URI } from '../src/async-lift-control-plane.js';
import { isPassingRepairFailure } from '../src/local-repair-pause.js';
import {
  KA_VM_AUTHOR_ADDRESS, kaVmPublishRequest, kaVmRecoveryEvidence, recoveredResolution, stageKnowledgeAssetShareSnapshot,
} from '../../../scripts/testing/ka-vm-publish.js';

const PASS_MS = 5_000;
const busy = () => new StoreSchedulerBusyError('queue_wait_timeout', 'normal', 'agent.publish.namedKaVmLifecycle');

/** A node whose publishes are confirmed on chain while their local records are not written, and its recovery every 5 s. */
async function heldPublishes(config: Partial<AsyncLiftPublisherConfig> = {}) {
  const store = new OxigraphStore();
  const clock = { now: 1_000_000 };
  /** Why the repair of an asset fails, by its name. An asset without an entry is repaired. */
  const refusals = new Map<string, () => unknown>();
  /** What happens during a try, by the name of the asset. */
  const during = new Map<string, (signal?: AbortSignal) => Promise<unknown>>();
  const tries: { name: string; at: number }[] = [];
  const sent: string[] = [];
  let ids = 0;
  const start = () => new TripleStoreAsyncLiftPublisher(store, {
    now: () => clock.now, idGenerator: () => `job-${++ids}`, detachReceiptReconciliation: true,
    chainProofResolver: async ({ txHash }) => recoveredResolution(txHash as `0x${string}`),
    knowledgeAssetVmPublishRecoveryResolver: async (_job, { txHash }) => kaVmRecoveryEvidence(txHash as `0x${string}`),
    knowledgeAssetVmPublishHandler: {
      execute: async ({ request, publishOptions }) => {
        sent.push(request.name);
        const signed = { txHash: `0x${sent.length.toString(16).padStart(64, '0')}`, operationKind: 'create' as const };
        await publishOptions.onBeforeBroadcast?.(signed);
        await publishOptions.onBroadcastAccepted?.(signed);
        throw busy();
      },
      finalizeRecovered: async ({ request, signal }) => {
        tries.push({ name: request.name, at: clock.now });
        await during.get(request.name)?.(signal);
        const refusal = refusals.get(request.name);
        if (refusal) throw refusal();
      },
    },
    ...config,
  });
  const publisher = start();
  const publish = async (name: string, wallet = 'wallet-1', by = publisher) => {
    await stageKnowledgeAssetShareSnapshot({ store, shareOperationId: `share-${name}` });
    const jobId = await by.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name, shareOperationId: `share-${name}` }));
    expect((await by.processNext(wallet))?.jobId).toBe(jobId);
    await by.drainDetachedExecutions();
    return jobId;
  };
  /** The passes of `ms`, one every 5 s, the first one right away. */
  const passes = async (ms: number, by = publisher) => {
    for (const end = clock.now + ms; clock.now < end; clock.now += PASS_MS) {
      await by.reconciliationScheduling.reconcile().catch((error: unknown) => { if (!isPassingRepairFailure(error)) throw error; });
    }
  };
  const triesOf = (name: string) => tries.filter((entry) => entry.name === name);
  const secondsBetween = (name: string) => triesOf(name).slice(1).map(({ at }, i) => (at - triesOf(name)[i]!.at) / 1000);
  const statusOf = async (jobId: string) => (await publisher.getStatus(jobId))?.status;
  return { store, clock, refusals, during, sent, start, publisher, publish, passes, triesOf, secondsBetween, statusOf };
}

type Node = Awaited<ReturnType<typeof heldPublishes>>;
const asset = (name: string) => ({ contextGraphId: 'music-social', name, agentAddress: KA_VM_AUTHOR_ADDRESS });

describe('the pause between two tries of a local repair', () => {
  it('grows while the store refuses the repair, up to two minutes', async () => {
    const node = await heldPublishes();
    node.refusals.set('albums', busy);
    const jobId = await node.publish('albums');
    await node.passes(15 * 60_000);
    // On every pass these would be 180 tries.
    expect(node.secondsBetween('albums')).toEqual([5, 10, 20, 40, 80, 120, 120, 120, 120, 120, 120]);
    // The job is held as before, still counts as work to do, and nothing was sent again.
    expect(await node.statusOf(jobId)).toBe('broadcast');
    expect(await node.publisher.reconciliationScheduling.reconcile()).toEqual({ reconciled: 0, pendingWork: true });
    expect(node.sent).toEqual(['albums']);
  });

  it('ends with the repair once the store is well again', async () => {
    const node = await heldPublishes();
    node.refusals.set('albums', busy);
    const jobId = await node.publish('albums');
    await node.passes(10 * 60_000);
    node.refusals.clear();
    await node.passes(2 * 60_000);
    expect(await node.statusOf(jobId)).toBe('finalized');
    expect(node.sent).toEqual(['albums']);
    const tries = node.triesOf('albums').length;
    await node.passes(10 * 60_000);
    expect(node.triesOf('albums')).toHaveLength(tries);
  });

  it('grows too while only the record of the finished repair is refused', async () => {
    const node = await heldPublishes();
    const jobId = await node.publish('albums');
    const replace = node.store.replaceSubjectAndInsert.bind(node.store);
    let isBusy = true;
    node.store.replaceSubjectAndInsert = async (...args) => {
      if (isBusy && args[2].some((quad) => quad.predicate === CONTROL_STATUS && quad.object === '"finalized"')) throw busy();
      return replace(...args);
    };
    await expect(node.publisher.reconciliationScheduling.reconcile()).rejects.toThrow('queue wait timeout');
    node.clock.now += PASS_MS;
    await node.passes(70_000);
    expect(node.secondsBetween('albums')).toEqual([5, 10, 20]);
    isBusy = false;
    await node.passes(PASS_MS);
    expect(await node.statusOf(jobId)).toBe('finalized');
  });

  it('grows when the time of a pass runs out during the repair', async () => {
    const node = await heldPublishes({ chainProofDispatchTimeBudgetMs: 30 });
    node.refusals.set('albums', () => new Error('unused'));
    await node.publish('albums');
    const slow = node.start();
    // The repair answers after the end of the pass, whatever it says then.
    (slow as any).knowledgeAssetVmPublishHandler.finalizeRecovered = async ({ signal }: { signal: AbortSignal }) => {
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      tries += 1;
      throw new Error('recovery deadline reached');
    };
    let tries = 0;
    await node.passes(35_000, slow);
    expect(tries).toBe(3);
  });

  it('is not made for a failure that does not pass by itself', async () => {
    const node = await heldPublishes();
    node.refusals.set('albums', () => new Error('the lifecycle writer is busy'));
    const jobId = await node.publish('albums');
    await node.passes(60_000);
    expect(node.triesOf('albums')).toHaveLength(12);
    expect(await node.statusOf(jobId)).toBe('broadcast');
  });

  it.each(['a restart', 'a recovery by hand', 'a recovery by hand through the other instance'])('begins anew with %s', async (how) => {
    const node = await heldPublishes();
    node.refusals.set('albums', busy);
    await node.publish('albums');
    await node.passes(5 * 60_000);
    const before = node.triesOf('albums').length;
    const by = how === 'a recovery by hand' ? node.publisher : node.start();
    if (how === 'a restart') await by.reconciliationScheduling.recover();
    else await by.recover();
    expect(node.triesOf('albums')).toHaveLength(before + 1);
    node.clock.now += PASS_MS;
    await node.passes(35_000, how === 'a restart' ? by : node.publisher);
    expect(node.secondsBetween('albums').slice(-3)).toEqual([5, 10, 20]);
  });
});

describe('who meets a job in its pause', () => {
  it('leaves the publishes and repairs of other assets as they were', async () => {
    const node = await heldPublishes();
    node.refusals.set('albums', busy);
    node.refusals.set('songs', () => new Error('the lifecycle writer is busy'));
    await node.publish('albums');
    await node.passes(5 * 60_000);
    // The same wallet publishes on, and the repair of that publish has its own tries.
    const songs = await node.publish('songs');
    await node.passes(15_000);
    expect(node.triesOf('songs')).toHaveLength(3);
    node.refusals.delete('songs');
    const artists = await node.publish('artists');
    await node.passes(PASS_MS);
    expect(await node.statusOf(songs)).toBe('finalized');
    expect(await node.statusOf(artists)).toBe('finalized');
    expect(node.triesOf('artists')).toHaveLength(1);
    expect(node.sent).toEqual(['albums', 'songs', 'artists']);
  });

  it.each([
    ['new content of the asset', async (node: Node) => {
      expect(await readOpenQueuedTransactions(node.store, asset('albums'))).toHaveLength(1);
    }],
    ['a direct publish of the same version', async (node: Node) => {
      await expect(refuseBesideQueuedTransaction(node.store, asset('albums'), '1')).rejects.toThrow('not settled yet');
    }],
    ['a queued publish of its next version', async (node: Node) => {
      await expect(node.start().enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({
        name: 'albums', shareOperationId: 'share-next', assertionVersion: '2', intentKey: `sha256:${'cd'.repeat(32)}`,
      }))).rejects.toBeInstanceOf(AsyncLiftJobConflictError);
    }],
    ['the same request once more', async (node: Node) => {
      expect(await node.start().enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'albums', shareOperationId: 'share-albums' })))
        .toBe('job-1');
    }],
  ])('tries on the next pass when %s waits for it', async (_who, ask) => {
    const node = await heldPublishes();
    node.refusals.set('albums', busy);
    const jobId = await node.publish('albums');
    await node.passes(5 * 60_000);
    const before = node.triesOf('albums').length;
    await node.passes(PASS_MS);
    expect(node.triesOf('albums')).toHaveLength(before);
    await ask(node);
    await node.passes(PASS_MS);
    expect(node.triesOf('albums')).toHaveLength(before + 1);
    // Who asks again gets the next pass as well.
    node.refusals.clear();
    await ask(node);
    await node.passes(PASS_MS);
    expect(await node.statusOf(jobId)).toBe('finalized');
    expect(node.sent).toEqual(['albums']);
  });

  it('tries on every pass while the wallet of the job cannot be released', async () => {
    const node = await heldPublishes();
    await node.publish('albums');
    const remove = node.store.deleteByPatternWithoutCount.bind(node.store);
    let refused = 0;
    node.store.deleteByPatternWithoutCount = async (pattern, ...rest) => {
      if (pattern.graph === DEFAULT_WALLET_LOCK_GRAPH_URI) { refused += 1; throw busy(); }
      return remove(pattern, ...rest);
    };
    await node.passes(60_000);
    expect(refused).toBe(12);
    expect(node.triesOf('albums')).toHaveLength(0);
    node.store.deleteByPatternWithoutCount = remove;
    await node.passes(PASS_MS);
    expect(node.triesOf('albums')).toHaveLength(1);
  });
});

describe('who reads a job in its pause', () => {
  it.each(['getStatus', 'inspectPreparedPayload'] as const)('all the time through %s gets a try every 30 s, not on every pass', async (read) => {
    const node = await heldPublishes();
    node.refusals.set('albums', busy);
    const jobId = await node.publish('albums');
    const api = node.start();
    for (let pass = 0; pass < 60; pass += 1) {
      await api[read](jobId);
      await node.passes(PASS_MS);
    }
    expect(node.secondsBetween('albums')).toEqual([5, 10, 20, 30, 30, 30, 30, 30, 30, 30, 30]);
    // And sees the repair at most 30 s and one pass after the store is well again.
    node.refusals.clear();
    const from = node.clock.now;
    while ((await api.getStatus(jobId))?.status !== 'finalized') await node.passes(PASS_MS);
    expect(node.clock.now - from).toBeLessThanOrEqual(35_000);
  });

  it('once gets the next pass when the last try was 30 s ago or more, and leaves the later pauses as they are', async () => {
    const node = await heldPublishes();
    node.refusals.set('albums', busy);
    const jobId = await node.publish('albums');
    // Tries at 0, 5, 15, 35, 75, 155 and 275 s.
    await node.passes(315_000);
    expect(node.triesOf('albums')).toHaveLength(7);
    await node.publisher.getStatus(jobId);
    await node.passes(4 * 60_000);
    expect(node.secondsBetween('albums').slice(-3)).toEqual([120, 40, 120]);
  });

  it('has no effect on another job, and none by reading the list', async () => {
    const node = await heldPublishes();
    node.refusals.set('albums', busy);
    node.refusals.set('songs', busy);
    await node.publish('albums');
    const songs = await node.publish('songs', 'wallet-2');
    for (let pass = 0; pass < 60; pass += 1) {
      await node.publisher.getStatus(songs);
      expect(await node.publisher.list()).toHaveLength(2);
      await node.passes(PASS_MS);
    }
    expect(node.secondsBetween('albums')).toEqual([5, 10, 20, 40, 80, 120]);
    expect(node.secondsBetween('songs')).toEqual([5, 10, 20, 30, 30, 30, 30, 30, 30, 30, 30]);
  });
});

describe('while a try is running', () => {
  it.each([
    ['new content begins to wait', PASS_MS, (node: Node) => readOpenQueuedTransactions(node.store, asset('albums'))],
    ['somebody reads the job', 30_000, (node: Node) => node.publisher.getStatus('job-1')],
  ] as const)('and %s, the next try comes for them', async (_what, expected, ask) => {
    const node = await heldPublishes();
    node.refusals.set('albums', busy);
    await node.publish('albums');
    await node.passes(5 * 60_000);
    const before = node.triesOf('albums').length;
    let isAsked = false;
    node.during.set('albums', async () => { if (!isAsked) { isAsked = true; await ask(node); } });
    await node.passes(5 * 60_000);
    const [asked, next, later] = node.triesOf('albums').slice(before);
    expect(next!.at - asked!.at).toBe(expected);
    // It is answered once.
    expect(later!.at - next!.at).toBe(120_000);
  });
});

describe('many jobs whose repairs each use up a whole pass', () => {
  it('all get their turn, one after the other', async () => {
    const node = await heldPublishes({ chainProofDispatchTimeBudgetMs: 4 });
    const names = Array.from({ length: 20 }, (_, i) => `asset-${i}`);
    for (const [i, name] of names.entries()) await node.publish(name, `wallet-${i}`);
    const from = node.clock.now;
    for (const name of names) {
      node.refusals.set(name, () => new Error('recovery deadline reached'));
      node.during.set(name, async (signal) => {
        if (!signal!.aborted) await new Promise((resolve) => signal!.addEventListener('abort', resolve, { once: true }));
        node.clock.now += 15_000;
      });
    }
    // Two hours of a slow store, a pass of 15 s and 5 s until the next one.
    while (node.clock.now < from + 2 * 60 * 60_000) await node.passes(PASS_MS);
    const longestWait = Math.max(...names.map((name) => {
      const turns = [from, ...node.triesOf(name).map(({ at }) => at), node.clock.now];
      return Math.max(...turns.slice(1).map((at, i) => at - turns[i]!));
    }));
    expect(longestWait).toBeLessThanOrEqual(20 * 20_000 + 20_000);
  }, 60_000);
});

describe('a failure that passes by itself', () => {
  it.each<[string, unknown]>([
    ['the full queue of the store', new StoreSchedulerBusyError('queue_full', 'normal', 'x')],
    ['a wait timeout of that queue', busy()],
    ['a deadline of the store', new StoreOperationTimeoutError({ backend: 'blazegraph', operation: 'update', timeoutMs: 1 })],
    ['an interrupted read', new StoreReadTransportFailure(new TypeError('fetch failed'))],
    ['a store that is not reachable', new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) })],
    ['a store that is starting', new SparqlHttpResponseError('update', 503, '')],
    ['chain endpoints that are not reachable', new ChainRpcTransportError('RPC_ENDPOINTS_EXHAUSTED', 'x')],
    ['one of these as a cause', new Error('x', { cause: busy() })],
  ])('is %s', (_what, error) => { expect(isPassingRepairFailure(error)).toBe(true); });

  it.each<[string, unknown]>([
    ['a refused query', new SparqlHttpResponseError('update', 400, '')],
    ['an error that only reads like one', new Error('Store scheduler queue wait timeout')],
    ['an inconsistent record', Object.assign(new Error('x'), { code: 'KA_VM_RECOVERY_INCONSISTENT' })],
    ['an error that cannot be read', new Proxy({}, { get: vi.fn(() => { throw new Error('x'); }) })],
    ['nothing', undefined],
  ])('is not %s', (_what, error) => { expect(isPassingRepairFailure(error)).toBe(false); });
});
