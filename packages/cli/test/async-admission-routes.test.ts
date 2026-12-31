/**
 * The `async_admission_usage` HTTP figures, end to end through the real knowledge-assets routes:
 * which step answered each async share and async publish request, with what status and code.
 * The daemon's server wiring is reproduced by calling `beginAsyncAdmissionTrace` before the
 * route, as `lifecycle.ts` does; the agent and the publisher control are minimal fakes whose
 * failures stand in for the pre-queue reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import {
  buildStoreControlPath, configureStoreControlPath, getStoreControlPath, setStoreControlPathForTesting, StorePriorityScheduler,
} from '@origintrail-official/dkg-storage';
import { OxigraphStore, StoreSchedulerBusyError, type TripleStore } from '@origintrail-official/dkg-storage';
import { asyncAdmissionUsage } from '@origintrail-official/dkg-core';
import { AsyncLiftJobConflictError, TripleStoreAsyncPromoteQueue } from '@origintrail-official/dkg-publisher';
import { DKGAgent } from '@origintrail-official/dkg-agent';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import { beginAsyncAdmissionTrace } from '../src/daemon/async-admission-trace.js';
import { daemonState } from '../src/daemon/state.js';
import type { AsyncPublisherAvailability } from '../src/publisher-runner.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const CG = 'cg';
const NAME = 'albums';

describe('async admission outcomes by route and phase', () => {
  let server: Server | undefined;
  let baseUrl: string;
  let responseClosed: Promise<void>;
  let routeFinished: Promise<void>;

  beforeEach(() => {
    asyncAdmissionUsage.reset();
    daemonState.promoteWorkerAvailable = true;
    daemonState.promoteWorkerUnavailableReason = null;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((err) => (err ? reject(err) : resolve()));
      });
      server = undefined;
    }
    daemonState.promoteWorkerAvailable = false;
    daemonState.promoteWorkerUnavailableReason = null;
  });

  async function start(options: {
    agent?: Record<string, unknown>;
    publisherControl?: Record<string, unknown>;
    availability?: AsyncPublisherAvailability;
  } = {}) {
    const agent = {
      async listContextGraphs() {
        return [{ id: CG, uri: `did:dkg:context-graph:${CG}`, name: CG, subscribed: true, synced: true }];
      },
      async contextGraphExists(contextGraphId: string) {
        return contextGraphId === CG;
      },
      resolveAgentByToken: () => undefined,
      assertion: {
        async promoteAsync() {
          return { jobId: 'share-job-1' };
        },
      },
      ...options.agent,
    };
    const availability = options.availability ?? { available: true };
    const publisherState = availability.available
      ? { runtime: { walletIds: ['0x1111111111111111111111111111111111111111'] }, availability }
      : { runtime: null, availability };
    let noteClosed!: () => void, noteFinished!: () => void;
    responseClosed = new Promise(resolve => { noteClosed = resolve; });
    routeFinished = new Promise(resolve => { noteFinished = resolve; });
    server = createServer(async (req, res) => {
      res.once('close', () => noteClosed());
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      beginAsyncAdmissionTrace(req.method, url.pathname, res);
      try {
        await handleKnowledgeAssetsRoutes({
          req,
          res,
          agent,
          publisherControl: options.publisherControl ?? {},
          publisherState,
          config: {},
          startedAt: Date.now(),
          dashDb: { insertNotification: () => 1 },
          opWallets: {},
          network: {},
          tracker: {},
          memoryManager: {},
          bridgeAuthToken: undefined,
          nodeVersion: 'test',
          nodeCommit: 'test',
          catchupTracker: { jobs: new Map(), latestByContextGraph: new Map() },
          extractionRegistry: {},
          fileStore: {},
          extractionStatus: new Map(),
          assertionImportLocks: new Map(),
          vectorStore: {},
          embeddingProvider: null,
          validTokens: new Set(),
          apiHost: '127.0.0.1',
          apiPortRef: { value: 0 },
          url,
          path: url.pathname,
          requestAgentAddress: 'did:dkg:agent:test',
          authentication: requestAuthentication({ kind: 'anonymous' }),
          emitMemoryGraphChanged: () => {},
          emitNotification: () => {},
        } as any);
        if (!res.writableEnded && !res.destroyed) {
          res.statusCode = 404;
          res.end();
        }
      } catch (err: any) {
        if (res.destroyed) return;
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: `Unhandled: ${err?.message ?? err}` }));
      } finally { noteFinished(); }
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server!.address();
    if (!addr || typeof addr === 'string') throw new Error('server did not bind');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  async function post(verbPath: string, body: unknown) {
    const res = await fetch(`${baseUrl}/api/knowledge-assets/${NAME}/${verbPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    await res.json().catch(() => null);
    return res.status;
  }

  /** The server records on `close`, which can land just after the client has read the answer. */
  async function recorded(count = 1): Promise<string[]> {
    const deadline = Date.now() + 2_000;
    for (;;) {
      const entries = asyncAdmissionUsage.take().http
        .map((e) => `${e.route}/${e.phase}/${e.status}/${e.code}:${e.count}`);
      if (entries.length >= count || Date.now() > deadline) return entries;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  const publishBody = { contextGraphId: CG };
  const intent = { shareOperationId: 'op-1', contentScopeVersion: 'v', kaUal: 'did:dkg:x/1', intentKey: 'k' };

  describe('share_async', () => {
    it('cancels the real agent queue when HTTP closes during admission, without a late job', async () => {
      let release!: () => void, entered!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const waiting = new Promise<void>(resolve => { entered = resolve; });
      const inner = new OxigraphStore();
      let admissionSignal: AbortSignal | undefined;
      const store = new Proxy(inner, { get(target, prop) {
        if (prop === 'query') return async (...args: Parameters<TripleStore['query']>) => {
          if (args[1]?.source === 'publisher.asyncPromote.findActiveConflict') {
            entered(); await held;
          }
          return target.query(...args);
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } }) as TripleStore;
      const queue = new TripleStoreAsyncPromoteQueue(store, { admissionTimeoutMs: 5_000 });
      const enqueue = queue.enqueue.bind(queue);
      vi.spyOn(queue, 'enqueue').mockImplementation((request, options) => {
        admissionSignal = options?.signal;
        return enqueue(request, options);
      });
      const agent = Object.assign(Object.create(DKGAgent.prototype), {
        defaultAgentAddress: `0x${'11'.repeat(20)}`, _promoteQueue: queue,
      }) as DKGAgent;
      await start({ agent: { assertion: agent.assertion } });
      const controller = new AbortController();
      const response = fetch(`${baseUrl}/api/knowledge-assets/${NAME}/swm/share-async`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contextGraphId: CG }), signal: controller.signal,
      }).catch(error => error);
      try {
        try {
          await waiting;
          expect(admissionSignal?.aborted).toBe(false);
          controller.abort();
          await response;
          await responseClosed;
          expect(admissionSignal?.aborted).toBe(true);
        } finally { release(); }
        await routeFinished;
        expect(await queue.list()).toEqual([]);
      } finally {
        release();
        await routeFinished;
        await inner.close();
      }
    });

    it('does not enqueue after the client disconnects during write preflight', async () => {
      let release!: () => void, entered!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const waiting = new Promise<void>(resolve => { entered = resolve; });
      const promoteAsync = vi.fn(async () => ({ jobId: 'must-not-be-created' }));
      await start({ agent: {
        async listContextGraphs() {
          entered(); await held;
          return [{ id: CG, uri: `did:dkg:context-graph:${CG}`, name: CG, subscribed: true, synced: true }];
        },
        assertion: { promoteAsync },
      } });
      const controller = new AbortController();
      const response = fetch(`${baseUrl}/api/knowledge-assets/${NAME}/swm/share-async`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contextGraphId: CG }), signal: controller.signal,
      }).catch(error => error);
      try {
        await waiting;
        controller.abort();
        await response;
        await responseClosed;
      } finally { release(); }
      await routeFinished;
      expect(promoteAsync).not.toHaveBeenCalled();
    });

    it('answers an unparseable body in the request phase', async () => {
      await start();
      expect(await post('swm/share-async', 'not json')).toBe(400);
      expect(await recorded()).toEqual(['share_async/request/400/-:1']);
    });

    it('answers a missing worker in the request phase with its code', async () => {
      daemonState.promoteWorkerAvailable = false;
      await start();
      expect(await post('swm/share-async', { contextGraphId: CG })).toBe(503);
      expect(await recorded()).toEqual(['share_async/request/503/-:1']);
    });

    it('answers an unknown context graph in the write preflight', async () => {
      await start();
      expect(await post('swm/share-async', { contextGraphId: 'nobody-home' })).toBe(400);
      expect(await recorded()).toEqual(['share_async/write_preflight/400/CONTEXT_GRAPH_NOT_FOUND:1']);
    });

    it('records an accepted share as enqueue', async () => {
      await start();
      expect(await post('swm/share-async', { contextGraphId: CG, entities: 'all' })).toBe(200);
      expect(await recorded()).toEqual(['share_async/enqueue/200/-:1']);
    });

    it('answers an enqueue conflict in the enqueue phase', async () => {
      const { PromoteJobConflictError } = await import('@origintrail-official/dkg-publisher');
      await start({
        agent: {
          assertion: {
            async promoteAsync() {
              throw new PromoteJobConflictError('albums', 'existing-job');
            },
          },
        },
      });
      expect(await post('swm/share-async', { contextGraphId: CG })).toBe(409);
      expect(await recorded()).toEqual(['share_async/enqueue/409/-:1']);
    });
  });

  describe('publish_async', () => {
    it('answers an unavailable publisher in the request phase', async () => {
      await start({
        availability: {
          available: false,
          reason: 'publisher_startup_failed',
          retryable: false,
          operatorActionRequired: true,
        } as AsyncPublisherAvailability,
      });
      expect(await post('vm/publish-async', publishBody)).toBe(503);
      expect(await recorded()).toEqual(['publish_async/request/503/async_publisher_unavailable:1']);
    });

    it('answers a stale intent in intent resolution', async () => {
      await start({
        agent: {
          resolveFinalizedAssertionVmPublishIntent: async () => {
            throw Object.assign(new Error('share changed'), { code: 'PUBLISH_INTENT_STALE' });
          },
        },
      });
      expect(await post('vm/publish-async', publishBody)).toBe(409);
      expect(await recorded()).toEqual(['publish_async/intent_resolution/409/PUBLISH_INTENT_STALE:1']);
    });

    it('answers a stale snapshot, and a busy store, in the snapshot preflight', async () => {
      let failure: unknown = Object.assign(new Error('share snapshot missing'), { code: 'PUBLISH_INTENT_STALE' });
      await start({
        agent: {
          resolveFinalizedAssertionVmPublishIntent: async () => intent,
          preflightKnowledgeAssetVmPublishSnapshot: async () => {
            throw failure;
          },
        },
      });
      expect(await post('vm/publish-async', publishBody)).toBe(409);
      failure = new StoreSchedulerBusyError('queue_full', 'normal', 'query');
      expect(await post('vm/publish-async', publishBody)).toBe(503);

      expect(await recorded(2)).toEqual([
        'publish_async/snapshot_preflight/409/PUBLISH_INTENT_STALE:1',
        'publish_async/snapshot_preflight/503/STORE_SCHEDULER_BUSY:1',
      ]);
    });

    it('answers an enqueue conflict in the enqueue phase', async () => {
      await start({
        agent: {
          resolveFinalizedAssertionVmPublishIntent: async () => intent,
          preflightKnowledgeAssetVmPublishSnapshot: async () => {},
        },
        publisherControl: {
          enqueueKnowledgeAssetVmPublish: async () => {
            throw new AsyncLiftJobConflictError('albums', 'existing-job');
          },
        },
      });
      expect(await post('vm/publish-async', publishBody)).toBe(409);
      expect(await recorded()).toEqual(['publish_async/enqueue/409/-:1']);
    });

    it.each([
      ['2147483647', 2_147_483_647],
      ['2147483648', 10_000],
    ] as const)('admits on an idle publisher with a store wait of %s ms', async (configured, effective) => {
      vi.stubEnv('DKG_STORE_QUEUE_WAIT_TIMEOUT_MS', configured);
      const store = new OxigraphStore();
      try {
        const path = buildStoreControlPath({ share: 0, publisher: 2 }, new StorePriorityScheduler());
        setStoreControlPathForTesting(path);
        const publisher = new TripleStoreAsyncLiftPublisher(store);
        const enqueue = vi.spyOn(publisher, 'enqueueKnowledgeAssetVmPublish');
        await start({
          agent: {
            resolveFinalizedAssertionVmPublishIntent: async () => kaVmPublishRequest({ name: NAME }),
            preflightKnowledgeAssetVmPublishSnapshot: async () => {},
          },
          publisherControl: { enqueueKnowledgeAssetVmPublish: enqueue.bind(publisher) },
        });
        expect(await post('vm/publish-async', publishBody)).toBe(202);
        expect(path.publisher?.snapshot.queueWaitTimeoutMs).toBe(effective);
        expect(enqueue.mock.calls[0]?.[1]?.claimWait?.timeoutMs).toBe(effective);
      } finally {
        vi.unstubAllEnvs();
        setStoreControlPathForTesting();
        await store.close();
      }
    });

    // With settings, the path comes from the node's store configuration, as the daemon sets it up. Its publisher
    // queue bounds the wait only on an external store that has the queue.
    it.each([
      ['withdrawn', 40, undefined],
      ['withdrawn', 10_000, undefined],
      ['withdrawn', 10_000, { backend: 'oxigraph-server', configured: 'publisher:2' }],
      ['granted', 40, undefined],
      ['unbounded', 10_000, { backend: 'oxigraph-server', configured: 0 }],
      ['unbounded', 10_000, { backend: 'oxigraph-worker', configured: 'publisher:2' }],
    ] as const)('handles publisher lock contention (%s, %i ms, %j)', async (scenario, timeoutMs, settings) => {
      const unbounded = scenario === 'unbounded';
      const withdrawn = scenario === 'withdrawn';
      const { intentKey: contendedKey } = kaVmPublishRequest({ name: NAME });
      vi.stubEnv('DKG_STORE_CONTROL_RESERVED_SLOTS', undefined);
      setStoreControlPathForTesting();
      const store = new OxigraphStore();
      const publisher = new TripleStoreAsyncLiftPublisher(store, { journalWrites: true });
      function signal() {
        let resolve!: () => void;
        const promise = new Promise<void>((done) => { resolve = done; });
        return { promise, resolve };
      }
      const entered = signal();
      const release = signal();
      const enqueued = signal();
      const granted = signal();
      const finish = signal();
      const appending = signal();
      const appended = signal();
      const insert = store.insert.bind(store);
      store.insert = async (...args) => {
        // Hold only the granted request's own journal entry, not the owner's.
        if (scenario === 'granted' && args[1]?.source === 'publisher.asyncLift.appendJournalEntry'
          && JSON.stringify(args[0]).includes(contendedKey.replace('sha256:', ''))) {
          appending.resolve();
          await appended.promise;
        }
        return await insert(...args);
      };
      const query = store.query.bind(store);
      let reads = 0;
      store.query = async (...args) => {
        const result = await query(...args);
        if (args[1]?.source === 'publisher.asyncLift.findActiveVmPublish') {
          if (++reads === 1) {
            entered.resolve();
            await release.promise;
          } else if (scenario === 'granted') {
            granted.resolve();
            await finish.promise;
          }
        }
        return result;
      };
      if (settings) {
        expect(configureStoreControlPath(settings)).toBe(true);
        expect(getStoreControlPath().publisher !== undefined).toBe(settings.configured !== 0);
      } else {
        setStoreControlPathForTesting(buildStoreControlPath(
          { share: 0, publisher: 2 }, new StorePriorityScheduler({ queueWaitTimeoutMs: timeoutMs }),
        ));
      }
      const owner = publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({
        name: 'other', shareOperationId: 'other-op', intentKey: `sha256:${'cd'.repeat(32)}`,
      }));
      try {
        await entered.promise;
        let enqueuedOnce = false;
        const settled = vi.fn();
        const enqueue = vi.fn<TripleStoreAsyncLiftPublisher['enqueueKnowledgeAssetVmPublish']>((...args) => {
          // Control just the contended call. HTTP setup and the retry use real time.
          if (!enqueuedOnce) {
            enqueuedOnce = true;
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
          }
          const call = publisher.enqueueKnowledgeAssetVmPublish(...args);
          void call.then(settled, settled);
          enqueued.resolve();
          return call;
        });
        await start({
          agent: {
            resolveFinalizedAssertionVmPublishIntent: async () => kaVmPublishRequest({ name: NAME }),
            preflightKnowledgeAssetVmPublishSnapshot: async () => {},
          },
          publisherControl: { enqueueKnowledgeAssetVmPublish: enqueue },
        });
        const pending = fetch(`${baseUrl}/api/knowledge-assets/${NAME}/vm/publish-async`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(publishBody),
        });
        await enqueued.promise;
        if (withdrawn) {
          await vi.advanceTimersByTimeAsync(timeoutMs - 1);
          expect(settled).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(settled).toHaveBeenCalledOnce();
          vi.useRealTimers();
        } else if (unbounded) {
          await vi.advanceTimersByTimeAsync(timeoutMs + 1);
          expect(settled).not.toHaveBeenCalled();
          vi.useRealTimers();
          release.resolve();
        } else {
          await vi.advanceTimersByTimeAsync(timeoutMs - 1);
          release.resolve();
          await granted.promise;
          await vi.advanceTimersByTimeAsync(2);
          expect(settled).not.toHaveBeenCalled();
          vi.useRealTimers();
          finish.resolve();
          // Past the lock deadline, the granted call still waits for its own journal entry.
          await appending.promise;
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(settled).not.toHaveBeenCalled();
          appended.resolve();
        }
        const res = await pending;
        expect(enqueue.mock.calls[0]?.[1]?.claimWait?.timeoutMs).toBe(unbounded ? undefined : timeoutMs);
        if (withdrawn) {
          expect(res.status).toBe(503);
          expect(res.headers.get('retry-after')).toBe('1');
          expect(await res.json()).toEqual({
            code: 'STORE_SCHEDULER_BUSY', jobCreated: false, retryable: true, error: expect.any(String),
            outcome: 'not_started', reason: 'queue_wait_timeout', priority: 'control',
          });
          release.resolve();
          // A distinct intent must pass the same lock before we inspect the
          // result. A same-intent retry could otherwise mask late creation.
          const barrier = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({
            name: 'barrier', shareOperationId: 'barrier-op', intentKey: `sha256:${'ef'.repeat(32)}`,
          }));
          expect(reads).toBe(2);
          expect((await publisher.list()).map(j => j.jobId).sort()).toEqual([await owner, barrier].sort());
          const { contextGraphId, name, intentKey } = kaVmPublishRequest({ name: NAME });
          const journal = () => publisher.readJournalByIntent({ contextGraphId, name, intentKey });
          expect((await journal()).entries).toHaveLength(0);
          expect(await post('vm/publish-async', publishBody)).toBe(202);
          const entries = (await journal()).entries;
          expect(entries).toHaveLength(1);
          expect(await publisher.list()).toHaveLength(3);
          expect([await owner, barrier]).not.toContain(entries[0]!.jobId);
          return;
        }
        expect(res.status).toBe(202);
        const { jobId } = await res.json() as { jobId: string };
        expect(jobId).not.toBe(await owner);
        expect(await publisher.list()).toContainEqual(expect.objectContaining({ jobId }));
        if (scenario === 'granted') {
          const { contextGraphId, name, intentKey } = kaVmPublishRequest({ name: NAME });
          const { entries } = await publisher.readJournalByIntent({ contextGraphId, name, intentKey });
          expect(entries.map((entry) => entry.jobId)).toEqual([jobId]);
        }
      } finally {
        if (vi.isFakeTimers()) vi.useRealTimers();
        release.resolve();
        finish.resolve();
        appended.resolve();
        await owner;
        vi.unstubAllEnvs();
        setStoreControlPathForTesting();
        await store.close();
      }
    });

    it('does not attest to a missing job for a similar error from enqueue', async () => {
      setStoreControlPathForTesting(buildStoreControlPath(
        { share: 0, publisher: 2 }, new StorePriorityScheduler({ queueWaitTimeoutMs: 40 }),
      ));
      const other = new StoreSchedulerBusyError('queue_wait_timeout', 'control', 'vmPublish.admissionLock');
      const enqueue = vi.fn<TripleStoreAsyncLiftPublisher['enqueueKnowledgeAssetVmPublish']>()
        .mockRejectedValue(other);
      try {
        await start({
          agent: {
            resolveFinalizedAssertionVmPublishIntent: async () => intent,
            preflightKnowledgeAssetVmPublishSnapshot: async () => {},
          },
          publisherControl: { enqueueKnowledgeAssetVmPublish: enqueue },
        });
        const res = await fetch(`${baseUrl}/api/knowledge-assets/${NAME}/vm/publish-async`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(publishBody),
        });
        const wait = enqueue.mock.calls[0]?.[1]?.claimWait;
        expect(wait?.timeoutMs).toBe(40);
        expect(wait?.refusal).toMatchObject({ reason: other.reason, priority: other.priority, operation: other.operation });
        expect(wait?.refusal).not.toBe(other);
        expect(res.status).toBe(503);
        expect(await res.json()).not.toHaveProperty('jobCreated');
      } finally {
        setStoreControlPathForTesting();
      }
    });

    it('records an accepted publish as enqueue', async () => {
      await start({
        agent: {
          resolveFinalizedAssertionVmPublishIntent: async () => intent,
          preflightKnowledgeAssetVmPublishSnapshot: async () => {},
        },
        publisherControl: { enqueueKnowledgeAssetVmPublish: async () => 'job-1' },
      });
      expect(await post('vm/publish-async', publishBody)).toBe(202);
      expect(await recorded()).toEqual(['publish_async/enqueue/202/-:1']);
    });

    it('does not trace the other verbs of the same name', async () => {
      await start({ agent: { assertion: { async promote() { return { promotedCount: 1 }; } } } });
      await post('swm/share', { contextGraphId: CG });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(asyncAdmissionUsage.take().http).toEqual([]);
    });
  });
});
