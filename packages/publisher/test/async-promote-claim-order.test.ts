/**
 * Characterization of the share queue's `claimNext` order and its read/write sequence (OT-RFC-73 P4). Tagging the queue's
 * store calls must not change which job a worker is given, in what order, or what the claim reads and writes. This file passes
 * unchanged against the code before the tagging; later share-queue changes (paging, a bounded candidate read) have to keep it.
 *
 * Order: the jobs a claim may take are the queued ones and the retrying ones whose retry time has come, sorted by ready time
 * (`attempt.nextRetryAt` when set, else `enqueuedAt`) and then by `jobId.localeCompare`; a job whose claim lane a running job
 * still holds, one written by a newer format, and any job while the queue is paused are skipped.
 */
import { probeInspections } from './_helpers/promote-inspection-probe.js';
import { describe, expect, it } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncPromoteQueue } from '../src/async-promote-queue-impl.js';
import { ASYNC_PROMOTE_QUEUE_FORMAT_VERSION, type PromoteJob, type PromoteJobState } from '../src/async-promote-queue-types.js';
import { DEFAULT_PROMOTE_CONTROL_GRAPH_URI, PROMOTE_STATE, PROMOTE_PAYLOAD, jobSubject, expectBindings, parseJobPayload, serializeJobRecord } from '../src/async-promote-queue-utils.js';
import { readWorkerSnapshot } from '../src/promote-worker-snapshot.js';
import { recordShareStore } from './_helpers/share-control-recorder.js';

const AGENT = '0x1111111111111111111111111111111111111111';
const NOW = 1_700_000_000_000;

interface RowSpec {
  id: string;
  state: PromoteJobState;
  enqueuedAt?: number;
  nextRetryAt?: number;
  /** Assertion name; rows sharing one (and the agent lane) share a claim lane. */
  name?: string;
  formatVersion?: number;
  leaseExpiresAt?: number;
}

function row(spec: RowSpec): PromoteJob {
  return {
    jobId: spec.id,
    request: { contextGraphId: 'cg-order', assertionName: spec.name ?? spec.id, entities: 'all', agentAddress: AGENT },
    state: spec.state,
    enqueuedAt: spec.enqueuedAt ?? NOW,
    updatedAt: NOW,
    attempt: { count: spec.state === 'failed_retrying' || spec.state === 'running' ? 1 : 0, maxRetries: 3, nextRetryAt: spec.nextRetryAt },
    formatVersion: spec.formatVersion ?? ASYNC_PROMOTE_QUEUE_FORMAT_VERSION,
    ...(spec.state === 'running'
      ? { lease: { workerId: 'other', acquiredAt: NOW, expiresAt: spec.leaseExpiresAt ?? NOW + 60_000, lastHeartbeatAt: NOW, claimToken: `other:${spec.id}:t` },
        commitMarker: { promoteStarted: false, swmInserted: false, wmCleaned: false, lifecycleStamped: false, gossiped: false } }
      : {}),
  };
}

async function seeded(specs: RowSpec[], clock = NOW) {
  const inner = new OxigraphStore();
  await inner.insert(specs.flatMap((spec) => serializeJobRecord(row(spec), DEFAULT_PROMOTE_CONTROL_GRAPH_URI).jobQuads));
  const recorder = recordShareStore(inner);
  let now = clock;
  const queue = new TripleStoreAsyncPromoteQueue(recorder.store, { now: () => now, claimTokenGenerator: () => 't', backoff: () => 1_000 });
  return { queue, recorder, inner, now: () => now, setNow: (value: number) => { now = value; } };
}

/** Claim until the queue has nothing eligible; the ids in the order the worker was given them. */
async function drain(queue: TripleStoreAsyncPromoteQueue): Promise<string[]> {
  const order: string[] = [];
  for (;;) {
    const job = await queue.claimNext('worker');
    if (!job) return order;
    order.push(job.jobId);
  }
}

describe('claimNext order', () => {
  it('takes the oldest enqueued job first and breaks a tie on the job id', async () => {
    const { queue } = await seeded([
      { id: 'job-3', state: 'queued', enqueuedAt: NOW + 5 },
      { id: 'job-2', state: 'queued', enqueuedAt: NOW + 5 },
      { id: 'job-10', state: 'queued', enqueuedAt: NOW + 5 },
      { id: 'job-9', state: 'queued', enqueuedAt: NOW + 1 },
    ]);
    // job-9 is older; the same-millisecond rest sort as strings, so job-10 comes before job-2.
    expect(await drain(queue)).toEqual(['job-9', 'job-10', 'job-2', 'job-3']);
  });

  it('orders a retrying job by its retry time among queued jobs, and not before that time', async () => {
    const { queue, setNow } = await seeded([
      { id: 'queued-late', state: 'queued', enqueuedAt: NOW + 900 },
      { id: 'retry-soon', state: 'failed_retrying', enqueuedAt: NOW, nextRetryAt: NOW + 500 },
      { id: 'queued-early', state: 'queued', enqueuedAt: NOW + 100 },
      { id: 'retry-later', state: 'failed_retrying', enqueuedAt: NOW, nextRetryAt: NOW + 5_000 },
    ]);
    setNow(NOW + 400);
    expect(await queue.claimNext('worker')).toMatchObject({ jobId: 'queued-early' });
    expect(await queue.claimNext('worker')).toMatchObject({ jobId: 'queued-late' });
    expect(await queue.claimNext('worker')).toBeNull(); // retry-soon is not due yet at +400 ms: not before its time
    setNow(NOW + 600);
    expect(await queue.claimNext('worker')).toMatchObject({ jobId: 'retry-soon' });
    expect(await queue.claimNext('worker')).toBeNull();
    setNow(NOW + 5_000);
    expect(await queue.claimNext('worker')).toMatchObject({ jobId: 'retry-later' });
  });

  it('skips a job whose claim lane a running job still holds, until that lease ends', async () => {
    const { queue, setNow } = await seeded([
      { id: 'holder', state: 'running', name: 'same-asset', enqueuedAt: NOW, leaseExpiresAt: NOW + 60_000 },
      { id: 'waiting', state: 'queued', name: 'same-asset', enqueuedAt: NOW + 1 },
      { id: 'free', state: 'queued', name: 'other-asset', enqueuedAt: NOW + 2 },
    ]);
    expect(await drain(queue)).toEqual(['free']);
    // The holder's lease expires. Recovery finds the waiting job as the assertion's other active owner, so it parks the
    // holder for manual inspection instead of requeueing it, and the waiting job is the one claimed.
    setNow(NOW + 61_000);
    expect(await drain(queue)).toEqual(['waiting']);
    expect(await queue.getStatus('holder')).toMatchObject({ state: 'failed', reason: expect.stringContaining('recovery conflict') });
  });

  it('never claims a job written by a newer format, and claims nothing while paused', async () => {
    const { queue } = await seeded([
      { id: 'future', state: 'queued', enqueuedAt: NOW, formatVersion: ASYNC_PROMOTE_QUEUE_FORMAT_VERSION + 1 },
      { id: 'current', state: 'queued', enqueuedAt: NOW + 1 },
    ]);
    await queue.pause();
    expect(await queue.claimNext('worker')).toBeNull();
    await queue.resume();
    expect(await drain(queue)).toEqual(['current']);
  });
});

describe('claimNext store sequence', () => {
  it('reads each state and payload once across multiple active indexes and terminal siblings', async () => {
    const graph = DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
    const store = new OxigraphStore();
    try {
      const subject = jobSubject('contested');
      await store.insert([
        ...['lane-a', 'lane-b'].flatMap(name =>
          serializeJobRecord(row({ id: 'contested', state: 'running', name }), graph).jobQuads),
        { graph, subject, predicate: PROMOTE_STATE, object: '"queued"' },
        { graph, subject, predicate: PROMOTE_STATE, object: '"succeeded"' },
        { graph, subject: jobSubject('missing'), predicate: PROMOTE_STATE, object: '"queued"' },
      ]);
      const query = store.query.bind(store);
      store.query = async (...args) => {
        const result = await query(...args);
        const rows = expectBindings(result);
        expect(rows).toHaveLength(6);
        expect(rows.filter(r => r.state !== undefined)).toHaveLength(4);
        expect(rows.filter(r => r.payload !== undefined)).toHaveLength(2);
        return result;
      };
      const result = await readWorkerSnapshot(store, graph, 'active');
      expect(result.jobs).toEqual([]);
      expect(result.holders).toHaveLength(2);
      expect(result.inspection).toEqual(expect.arrayContaining([
        { subject, reason: 'conflicting-states' },
        { subject: jobSubject('missing'), reason: 'unreadable-payload' },
      ]));
    } finally { await store.close(); }
  });

  it.each([false, true])('recovers before a timed-out broad scan can occupy the FIFO worker (warm=%s)', async warm => {
    const { queue, inner } = await seeded([]);
    if (warm) {
      queue.workScheduling.attachScheduler({ onWorkAvailable() {} });
      expect(await queue.claimNext('watcher')).toBeNull();
    }
    for (const job of [
      row({ id: 'expired', state: 'running', leaseExpiresAt: NOW - 1 }),
      row({ id: 'other', state: 'queued' }), row({ id: 'more', state: 'queued' }),
    ]) await inner.insert(serializeJobRecord(job, DEFAULT_PROMOTE_CONTROL_GRAPH_URI).jobQuads);
    const timeout = new Error('active scan timed out');
    const read = inner.query.bind(inner);
    let blocked = false;
    const scopes: string[] = [];
    inner.query = async (query, options) => {
      if (blocked) throw new Error('worker still executing timed-out scan');
      if (options?.source) scopes.push(options.source);
      const result = await read(query, options);
      if (result.type === 'bindings' && result.bindings.some(binding => binding['job'] === jobSubject('other'))) {
        blocked = true;
        throw timeout;
      }
      return result;
    };
    await expect(queue.claimNext('worker')).rejects.toBe(timeout);
    expect(scopes[0]).toBe('publisher.asyncPromote.recoverExpired');
    expect(scopes.at(-1)).toBe('publisher.asyncPromote.claimNext.candidates');
    blocked = false;
    const job = await queue.getStatus('expired');
    expect(job?.state).toBe('queued');
    expect(job?.lease).toBeUndefined();
  });

  it('notices a shortened lease written through a different wrapper without a claim scan', async () => {
    const { queue, recorder, inner, now, setNow } = await seeded([{ id: 'live', state: 'running' }]);
    const writer = new TripleStoreAsyncPromoteQueue(recordShareStore(inner).store, { now, leaseMs: 50 });
    queue.workScheduling.attachScheduler({ onWorkAvailable() {} });
    expect(await queue.claimNext('watcher')).toBeNull();
    await writer.heartbeat('live', 'other:live:t');
    const offset = recorder.calls.length;
    setNow(NOW + 51);
    expect((await queue.claimNext('watcher'))?.jobId).toBe('live');
    const calls = recorder.calls.slice(offset).map(call => call.source);
    expect(calls[0]).toBe('publisher.asyncPromote.recoverExpired');
    expect(calls.indexOf('publisher.asyncPromote.claimNext.candidates')).toBeGreaterThan(1);
  });

  it('keeps a running job with a terminal sibling state until its lease ends, then frees its lane', async () => {
    const { queue, inner, setNow } = await seeded([
      { id: 'conflict', state: 'running', leaseExpiresAt: NOW + 5_000, name: 'shared' },
      { id: 'blocked', state: 'queued', name: 'shared' },
    ]);
    await inner.insert([{ graph: DEFAULT_PROMOTE_CONTROL_GRAPH_URI, subject: jobSubject('conflict'),
      predicate: PROMOTE_STATE, object: '"failed"' }]);
    const before = await retained(inner, 'conflict');
    expect(before).toHaveLength(2);
    expect(await queue.recoverOnStartup()).toEqual({ reclaimed: 0, abandoned: 0,
      inspection: [{ subject: jobSubject('conflict'), reason: 'conflicting-states' }] });
    expect(await queue.claimNext('worker')).toBeNull();
    expect(await retained(inner, 'conflict')).toEqual(before);
    setNow(NOW + 5_000);
    const seen: unknown[] = [];
    expect((await queue.claimNext('worker', (record, source) => { seen.push([source, record]); }))?.jobId).toBe('blocked');
    expect(seen).toEqual([['claimNext', { subject: jobSubject('conflict'), reason: 'conflicting-states' }]]);
    // A later share of the asset is waiting, so the damaged one ends and can be cleared.
    expect(await queue.getStatus('conflict')).toMatchObject({ state: 'failed', reason: expect.stringContaining('blocked already owns') });
    expect(await retained(inner, 'conflict')).toHaveLength(1);
    expect(await queue.clearTerminalJob('conflict')).toMatchObject({ outcome: 'cleared' });
  });

  it.each([[false, false], [false, true], [true, true]])(
    'recovers before a warm read (different wrapper=%s, timeout=%s)', async (separate, timeout) => {
    const { queue, recorder, inner, now, setNow } = await seeded([]);
    queue.workScheduling.attachScheduler({ onWorkAvailable() {} });
    expect(await queue.claimNext('watcher')).toBeNull();
    const other = new TripleStoreAsyncPromoteQueue(separate ? recordShareStore(inner).store : recorder.store, { now, leaseMs: 50 });
    await inner.insert(serializeJobRecord(row({ id: 'short', state: 'queued' }), DEFAULT_PROMOTE_CONTROL_GRAPH_URI).jobQuads);
    const claimed = await other.claimNext('writer');
    expect(claimed?.lease?.expiresAt).toBe(NOW + 50);
    setNow(NOW + 51);
    const read = inner.query.bind(inner);
    let broadReads = 0;
    inner.query = async (query, options) => {
      if (options?.source === 'publisher.asyncPromote.claimNext.candidates' && ++broadReads === 1) {
        const rows = expectBindings(await read(`SELECT ?payload WHERE { GRAPH <${DEFAULT_PROMOTE_CONTROL_GRAPH_URI}> {
          ?job <${PROMOTE_PAYLOAD}> ?payload } }`));
        const current = parseJobPayload(rows[0]?.['payload']);
        expect(current).toMatchObject({ jobId: 'short', state: 'queued' });
        expect(current?.lease).toBeUndefined();
        if (timeout) throw new Error('candidate timeout');
      }
      return read(query, options);
    };
    const next = queue.claimNext('watcher');
    if (timeout) {
      await expect(next).rejects.toThrow('candidate timeout');
      expect((await queue.getStatus('short'))?.state).toBe('queued');
      inner.query = read;
    }
    const fresh = await (timeout ? queue.claimNext('watcher') : next);
    expect(fresh).toMatchObject({ jobId: 'short', lease: { workerId: 'watcher', acquiredAt: NOW + 51 } });
    expect(broadReads).toBe(1);
    expect(fresh?.lease?.claimToken).not.toBe(claimed?.lease?.claimToken);
  });

  it('keeps an indexed running subject with no payload intact while reclaiming a valid sibling', async () => {
    const { queue, inner } = await seeded([{ id: 'valid', state: 'running', leaseExpiresAt: NOW - 1 }]);
    const subject = jobSubject('no-payload');
    const graph = DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
    await inner.insert([{ subject, graph, predicate: PROMOTE_STATE, object: '"running"' }]);
    const triples = async () => expectBindings(await inner.query(`SELECT ?p ?o WHERE { GRAPH <${graph}> {
      <${subject}> ?p ?o } }`));
    const before = await triples();
    expect(before).toHaveLength(1);
    expect(await queue.recoverOnStartup()).toMatchObject({ reclaimed: 1,
      inspection: [{ subject, reason: 'unreadable-payload' }] });
    expect(await triples()).toEqual(before);
    expect((await queue.claimNext('worker'))?.jobId).toBe('valid');
  });

  it.each([true, false])('a throwing observer getter preserves the claim result (fails=%s)', async fails => {
    const { queue, inner } = await seeded([{ id: 'valid', state: 'queued' }]);
    await inner.insert([{ graph: DEFAULT_PROMOTE_CONTROL_GRAPH_URI, subject: jobSubject('broken'),
      predicate: PROMOTE_STATE, object: '"queued"' }]);
    const failure = new Error('write failed');
    const probe = probeInspections(queue, fails ? failure : undefined);
    let reads = 0;
    const sink = { get observe(): never { reads++; throw new Error('observer unavailable'); } };
    const claim = queue.claimNext('test', () => sink.observe);
    if (fails) await expect(claim).rejects.toBe(failure);
    else await expect(claim).resolves.toMatchObject({ jobId: 'valid', state: 'running' });
    expect(probe.entered).toBe(true);
    expect(reads).toBe(1);
  });

  it('delivers startup disputes after a sibling recovery write rejects outside the lock', async () => {
    const { queue, inner } = await seeded([{ id: 'valid', state: 'running', leaseExpiresAt: NOW - 1 }]);
    const subject = jobSubject('broken');
    await inner.insert([{ graph: DEFAULT_PROMOTE_CONTROL_GRAPH_URI, subject, predicate: PROMOTE_STATE, object: '"running"' }]);
    const failure = new Error('expired lease write failed');
    const probe = probeInspections(queue, failure);
    await expect(queue.recoverOnStartup(probe.observe)).rejects.toBe(failure);
    expect(probe.seen).toEqual([{ held: false, record: { subject, reason: 'unreadable-payload' } }]);
  });

  it('keeps queued dispute history when an intervening pass checks only running leases', async () => {
    const { queue, inner, recorder, setNow } = await seeded([]);
    const subject = jobSubject('broken');
    const triple = { graph: DEFAULT_PROMOTE_CONTROL_GRAPH_URI, subject, predicate: PROMOTE_STATE, object: '"queued"' };
    await inner.insert([triple]);
    const probe = probeInspections(queue);
    queue.workScheduling.attachScheduler({ onWorkAvailable() {} });
    await queue.claimNext('test', probe.observe);
    const start = recorder.calls.length;
    await inner.insert([{ ...triple, predicate: 'urn:revision' }]);
    await queue.claimNext('test', probe.observe);
    expect(recorder.calls.slice(start).map(call => call.source)).toEqual(['publisher.asyncPromote.recoverExpired']);
    setNow(NOW + 1_001);
    await queue.claimNext('test', probe.observe);
    expect(probe.seen).toEqual([{ held: false, record: { subject, reason: 'unreadable-payload' } }]);
  });

  it('delivers claim disputes outside the lock even when a sibling claim fails', async () => {
    const { queue, inner } = await seeded([{ id: 'valid', state: 'queued' }]);
    const subject = jobSubject('broken');
    await inner.insert([{ graph: DEFAULT_PROMOTE_CONTROL_GRAPH_URI, subject, predicate: PROMOTE_STATE, object: '"queued"' }]);
    const failure = new Error('sibling claim write failed');
    const probe = probeInspections(queue, failure);
    await expect(queue.claimNext('test', record => {
      probe.observe(record);
      throw new Error('observer failed');
    })).rejects.toBe(failure);
    expect(probe.entered).toBe(true);
    expect(probe.seen).toEqual([{ held: false, record: { subject, reason: 'unreadable-payload' } }]);
  });

  it('reserves the lane of a queued payload beside a running one on a disputed record', async () => {
    const { queue, inner } = await seeded([
      { id: 'a', state: 'queued', name: 'left' }, { id: 'b', state: 'queued', name: 'right' },
      { id: 'other', state: 'queued' },
    ]);
    await inner.insert([row({ id: 'conflict', name: 'left', state: 'running' }), row({ id: 'conflict', name: 'right', state: 'queued' })]
      .flatMap(disputed => serializeJobRecord(disputed, DEFAULT_PROMOTE_CONTROL_GRAPH_URI).jobQuads));
    const terms = async () => expectBindings(await inner.query(`SELECT ?p ?o WHERE { GRAPH <${DEFAULT_PROMOTE_CONTROL_GRAPH_URI}> {
      <${jobSubject('conflict')}> ?p ?o } } ORDER BY ?p ?o`));
    const before = await terms();
    expect(await drain(queue)).toEqual(['other']);
    expect((await queue.getStatus('a'))?.state).toBe('queued');
    expect((await queue.getStatus('b'))?.state).toBe('queued');
    expect(await terms()).toEqual(before);
  });

  it.each(['throw', 'reject'] as const)('isolates a claim diagnostic that can %s and reserves both disputed lanes', async mode => {
    const { queue, inner, setNow } = await seeded([
      { id: 'a', state: 'queued', name: 'left' }, { id: 'b', state: 'queued', name: 'right' },
      { id: 'other', state: 'queued' },
    ]);
    for (const name of ['left', 'right']) {
      const disputed = row({ id: 'conflict', name, state: 'running' });
      await inner.insert(serializeJobRecord(disputed, DEFAULT_PROMOTE_CONTROL_GRAPH_URI).jobQuads);
    }
    const before = await retained(inner, 'conflict');
    expect(before).toHaveLength(2);
    const seen: unknown[] = [];
    queue.workScheduling.attachScheduler({ onWorkAvailable() {} });
    const observe = (record: unknown) => {
      seen.push(record);
      if (seen.length > 1) return;
      if (mode === 'throw') throw new Error('broken observer');
      return Promise.reject(new Error('rejected observer'));
    };
    expect((await queue.claimNext('worker', observe))?.jobId).toBe('other');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await queue.claimNext('worker', observe)).toBeNull();
    setNow(NOW + 1_001);
    expect(await queue.claimNext('worker', observe)).toBeNull();
    setNow(NOW + 2_002);
    expect(await queue.claimNext('worker', observe)).toBeNull();
    const alert = { subject: jobSubject('conflict'), reason: 'conflicting-payloads' };
    expect(seen).toEqual([alert, alert]);
    expect(await retained(inner, 'conflict')).toEqual(before);
    for (const id of ['a', 'b']) expect((await queue.getStatus(id))?.state).toBe('queued');
  });

  it('claims an independent job while an earlier inspection is still pending', async () => {
    const { queue, inner } = await seeded([{ id: 'free', state: 'queued' }]);
    const graph = DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
    const job = row({ id: 'problem', state: 'running' });
    await inner.insert(serializeJobRecord(job, graph).jobQuads);
    const subject = jobSubject('problem');
    await inner.insert([{ subject, graph, predicate: PROMOTE_STATE, object: '"queued"' }]);
    const gate = Promise.withResolvers<void>();
    const seen: unknown[] = [];
    const observer = (record: unknown) => { seen.push(record); return gate.promise; };
    try {
      expect((await queue.claimNext('one', observer))?.jobId).toBe('free');
      expect(await queue.claimNext('two', observer)).toBeNull();
      expect(seen).toEqual([{ subject, reason: 'conflicting-states' }]);
    } finally { gate.resolve(); }
  });

  it('reserves a live mismatched holder’s lane while permitting unrelated work', async () => {
    const { queue, inner } = await seeded([
      { id: 'blocked', name: 'shared', state: 'queued' }, { id: 'other', state: 'queued' },
    ]);
    const holder = row({ id: 'holder', name: 'shared', state: 'running' });
    const { jobQuads } = serializeJobRecord(holder, DEFAULT_PROMOTE_CONTROL_GRAPH_URI);
    await inner.insert(jobQuads.map(q => q.predicate === PROMOTE_STATE ? { ...q, object: '"queued"' } : q));
    expect(await drain(queue)).toEqual(['other']);
    expect(await queue.getStatus('holder')).toMatchObject({ state: 'running', lease: holder.lease });
    expect(await queue.getStatus('blocked')).toMatchObject({ state: 'queued' });
  });

  async function retained(inner: OxigraphStore, id: string) {
    const rows = await inner.query(`SELECT ?state ?payload WHERE { GRAPH <${DEFAULT_PROMOTE_CONTROL_GRAPH_URI}> {
      <${jobSubject(id)}> <${PROMOTE_STATE}> ?state ; <${PROMOTE_PAYLOAD}> ?payload .
    } } ORDER BY ?state`);
    return expectBindings(rows);
  }

  it('ends a record that is indexed as running but holds no lease', async () => {
    const { queue, inner } = await seeded([
      { id: 'ambiguous', state: 'queued', name: 'shared' },
      { id: 'blocked', state: 'queued', name: 'shared' }, { id: 'other', state: 'queued' },
    ]);
    await inner.insert([{ graph: DEFAULT_PROMOTE_CONTROL_GRAPH_URI, subject: jobSubject('ambiguous'),
      predicate: PROMOTE_STATE, object: '"running"' }]);
    expect(await retained(inner, 'ambiguous')).toHaveLength(2);
    expect(await drain(queue)).toEqual(['blocked', 'other']);
    expect(await retained(inner, 'ambiguous')).toHaveLength(1);
    expect(await queue.getStatus('ambiguous')).toMatchObject({ state: 'failed', reason: expect.stringContaining('blocked already owns') });
  });

  it('ends two payloads of one record as the share that got furthest', async () => {
    const { queue, inner } = await seeded([{ id: 'left-next', state: 'queued', name: 'left' }, { id: 'right-next', state: 'queued', name: 'right' }]);
    const started = row({ id: 'twice', name: 'left', state: 'running', leaseExpiresAt: NOW - 1 });
    started.commitMarker = { ...started.commitMarker!, promoteStarted: true };
    const fresh = { ...row({ id: 'twice', name: 'right', state: 'running', leaseExpiresAt: NOW - 2 }), updatedAt: NOW + 1 };
    for (const job of [started, fresh]) await inner.insert(serializeJobRecord(job, DEFAULT_PROMOTE_CONTROL_GRAPH_URI).jobQuads);
    expect(await queue.recoverOnStartup()).toMatchObject({ reclaimed: 0, abandoned: 1 });
    expect(await queue.getStatus('twice')).toMatchObject({ state: 'failed', request: { assertionName: 'left' } });
    expect(await drain(queue)).toEqual(['left-next', 'right-next']);
  });

  it('keeps a finished payload as it is and never writes over another job', async () => {
    const { queue, inner } = await seeded([{ id: 'healthy', state: 'queued' }]);
    const graph = DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
    const running = (id: string, job: PromoteJob) => inner.insert(serializeJobRecord(job, graph).jobQuads.map(q => ({
      ...q, subject: jobSubject(id), ...(q.predicate === PROMOTE_STATE ? { object: '"running"' } : {}) })));
    await running('done', row({ id: 'done', state: 'succeeded' }));
    await running('stray', row({ id: 'healthy', state: 'running', leaseExpiresAt: NOW - 1 }));
    expect(await queue.recoverOnStartup()).toMatchObject({ reclaimed: 0, abandoned: 2 });
    expect(await queue.getStatus('done')).toMatchObject({ jobId: 'done', state: 'succeeded' });
    expect(await queue.getStatus('stray')).toMatchObject({ jobId: 'stray', state: 'failed' });
    expect((await queue.claimNext('worker'))?.jobId).toBe('healthy');
    expect(await queue.recoverOnStartup()).toEqual({ reclaimed: 0, abandoned: 0 });
  });

  it.each([['conflicting-payloads', 'queued'], ['unreadable-payload', null], ['subject-mismatch', 'failed'], ['state-mismatch', 'failed']])(
    'surfaces %s on a running index and ends it with its lease as %s', async (reason, state) => {
      const { queue, inner } = await seeded([]);
      const graph = DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
      const subject = jobSubject('check');
      const job = row({ id: reason === 'subject-mismatch' ? 'different' : 'check',
        state: reason === 'state-mismatch' ? 'queued' : 'running', leaseExpiresAt: NOW - 1 });
      const payload = serializeJobRecord(job, graph).jobQuads.find(q => q.predicate === PROMOTE_PAYLOAD)!.object;
      const values = reason === 'conflicting-payloads' ? [payload, '"bad"'] : [reason === 'unreadable-payload' ? '"bad"' : payload];
      await inner.insert([{ graph, subject, predicate: PROMOTE_STATE, object: '"running"' },
        ...values.map(object => ({ graph, subject, predicate: PROMOTE_PAYLOAD, object }))]);
      const before = await retained(inner, 'check');
      expect((await queue.recoverOnStartup()).inspection).toEqual([{ subject, reason }]);
      if (state === null) expect(await retained(inner, 'check')).toEqual(before);
      expect((await queue.getStatus('check'))?.state ?? null).toBe(state);
      expect((await queue.recoverOnStartup()).inspection).toEqual(state === null ? [{ subject, reason }] : undefined);
    },
  );

  it('recovers an expired row whose state index names another state', async () => {
    const { queue, inner } = await seeded([]);
    expect(await queue.claimNext('worker')).toBeNull();
    for (const id of ['stale-index', 'consistent']) {
      const record = serializeJobRecord(row({ id, state: 'running', leaseExpiresAt: NOW - 1 }), DEFAULT_PROMOTE_CONTROL_GRAPH_URI);
      await inner.insert(record.jobQuads.map(q => id === 'stale-index' && q.predicate === PROMOTE_STATE
        ? { ...q, object: '"queued"' } : q));
    }
    expect(await drain(queue)).toEqual(['consistent', 'stale-index']);
    expect(await queue.getStatus('stale-index')).toMatchObject({ state: 'running', lease: { workerId: 'worker' } });
  });

  it('starts the new lease after slow recovery and candidate reads', async () => {
    const { queue, inner, setNow, recorder } = await seeded([{ id: 'expired', state: 'running', leaseExpiresAt: NOW }]);
    const read = inner.query.bind(inner);
    let time = NOW;
    inner.query = async (query, options) => {
      if (options?.source === 'publisher.asyncPromote.claimNext.candidates' || options?.source === 'publisher.asyncPromote.recoverExpired') setNow(time += 300_000);
      return read(query, options);
    };
    const claimed = await recorder.mark('claim', () => queue.claimNext('worker'));
    expect(claimed?.jobId).toBe('expired');
    expect(time).toBeGreaterThanOrEqual(NOW + 600_000);
    expect(claimed?.lease?.acquiredAt).toBe(time);
    await queue.heartbeat('expired', claimed!.lease!.claimToken);
    const calls = recorder.calls.map(call => call.source);
    expect(calls.indexOf('publisher.asyncPromote.writeJob')).toBeLessThan(calls.indexOf('publisher.asyncPromote.claimNext.candidates'));
  });

  it('recovers a late-visible lease while an all-writers generation stays unstable', async () => {
    const { inner, recorder, queue } = await seeded([]);
    expect(inner.writeRevisionCoverage).toBe('all-writers');
    Object.defineProperty(inner, 'getWriteRevision', { configurable: true, value: () => ({ generation: 9, stable: false }) });
    queue.workScheduling.attachScheduler({ onWorkAvailable() {} });
    expect(await queue.claimNext('worker')).toBeNull();
    const job = row({ id: 'late-visible', state: 'running', leaseExpiresAt: NOW - 1 });
    await inner.insert(serializeJobRecord(job, DEFAULT_PROMOTE_CONTROL_GRAPH_URI).jobQuads);
    const before = recorder.calls.length;
    expect((await queue.claimNext('worker'))?.jobId).toBe(job.jobId);
    const calls = recorder.calls.slice(before).map(call => call.source);
    expect(calls[0]).toBe('publisher.asyncPromote.recoverExpired');
    expect(calls).toContain('publisher.asyncPromote.writeJob');
    expect(calls.indexOf('publisher.asyncPromote.writeJob')).toBeLessThan(calls.indexOf('publisher.asyncPromote.claimNext.candidates'));
  });

  it('keeps recovery first on stores with only process-local revision coverage', async () => {
    const { inner, recorder } = await seeded([]);
    Object.defineProperty(inner, 'writeRevisionCoverage', { value: 'process-local' });
    const reader = new TripleStoreAsyncPromoteQueue(recorder.store, { now: () => NOW });
    await reader.claimNext('worker');
    const before = recorder.calls.length;
    await recorder.mark('claim', () => reader.claimNext('worker'));
    expect(recorder.calls.slice(before).map(call => call.source)).toEqual([
      'publisher.asyncPromote.recoverExpired', 'publisher.asyncPromote.claimNext.candidates',
    ]);
  });

  it('recovers an earlier lease before a timed-out broad read on another control graph revision', async () => {
    const { inner, recorder } = await seeded([]);
    const first = DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
    const second = first + ':second';
    let now = NOW;
    const warm = async (graphUri: string, delay: number) => {
      await inner.insert(serializeJobRecord(row({ id: 'shared', state: 'running', leaseExpiresAt: NOW + delay }), graphUri).jobQuads);
      const queue = new TripleStoreAsyncPromoteQueue(recorder.store, { graphUri, now: () => now });
      queue.workScheduling.attachScheduler({ onWorkAvailable() {} });
      expect(await queue.claimNext('watcher')).toBeNull();
      return queue;
    };
    const early = await warm(first, 50);
    const late = await warm(second, 900);
    expect(inner.getWriteRevision(first)).toEqual(inner.getWriteRevision(second));
    const read = inner.query.bind(inner);
    now += 50;
    inner.query = async (query, options) => {
      if (options?.source === 'publisher.asyncPromote.claimNext.candidates') throw new Error('candidate timeout');
      return read(query, options);
    };
    try {
      await expect(early.claimNext('watcher')).rejects.toThrow('candidate timeout');
      expect((await early.getStatus('shared'))?.state).toBe('queued');
      expect((await late.getStatus('shared'))?.state).toBe('running');
    } finally { inner.query = read; }
  });

  it('does not let a second store replace the first store’s idle lease deadline at the same revision', async () => {
    const early = await seeded([{ id: 'first', state: 'running', leaseExpiresAt: NOW + 50 }]);
    const late = await seeded([{ id: 'second', state: 'running', leaseExpiresAt: NOW + 900 }]);
    for (const { queue } of [early, late]) {
      queue.workScheduling.attachScheduler({ onWorkAvailable() {} });
      expect(await queue.claimNext('watcher')).toBeNull();
    }
    const revision = early.inner.getWriteRevision(DEFAULT_PROMOTE_CONTROL_GRAPH_URI);
    expect(revision.stable).toBe(true);
    expect(late.inner.getWriteRevision(DEFAULT_PROMOTE_CONTROL_GRAPH_URI)).toEqual(revision);
    early.setNow(NOW + 50);
    late.setNow(NOW + 50);
    const query = early.recorder.store.query.bind(early.recorder.store);
    early.recorder.store.query = async (sparql, options) => {
      if (options?.source === 'publisher.asyncPromote.claimNext.candidates') throw new Error('candidate timeout');
      return query(sparql, options);
    };
    try {
      await expect(early.queue.claimNext('first-worker')).rejects.toThrow('candidate timeout');
      expect((await early.queue.getStatus('first'))?.state).toBe('queued');
      expect((await late.queue.getStatus('second'))?.state).toBe('running');
      expect(await late.queue.claimNext('late-worker')).toBeNull();
    } finally { early.recorder.store.query = query; }
  });

  it.each([false, true])('bounds idle process-local queries and respects lease deadlines, lease=%s', async lease => {
    const { inner, recorder } = await seeded(lease ? [{ id: 'early', state: 'running', leaseExpiresAt: NOW + 500 }] : []);
    Object.defineProperty(inner, 'writeRevisionCoverage', { value: 'process-local' });
    let now = NOW;
    const reader = new TripleStoreAsyncPromoteQueue(recorder.store, { now: () => now });
    reader.workScheduling.attachScheduler({ onWorkAvailable() {} });
    await reader.claimNext('worker');
    const before = recorder.calls.length;
    const deadline = NOW + (lease ? 500 : 1000);
    for (now += 100; now < deadline; now += 100) expect(await reader.claimNext('worker')).toBeNull();
    expect(recorder.calls).toHaveLength(before);
    const claimed = await recorder.mark('claim', () => reader.claimNext('worker'));
    expect(claimed?.jobId).toBe(lease ? 'early' : undefined);
    expect(recorder.calls[before]?.source).toBe('publisher.asyncPromote.recoverExpired');
  });

  it('keeps independent stores warm for the same control graph', async () => {
    const stores = [await seeded([]), await seeded([])];
    for (const { queue } of stores) await queue.claimNext('worker');
    for (const { queue, recorder } of stores) {
      const before = recorder.calls.length;
      await recorder.mark('claim', () => queue.claimNext('worker'));
      expect(recorder.calls.slice(before).map(call => call.source)).toEqual(['publisher.asyncPromote.claimNext.candidates']);
    }
  });

  it('opens the claim scan at a known expiry after another queue completed that lease', async () => {
    const { queue, inner, setNow } = await seeded([{ id: 'short', state: 'running', leaseExpiresAt: NOW + 100 }]);
    queue.workScheduling.attachScheduler({ onWorkAvailable() {} });
    expect(await queue.claimNext('watcher')).toBeNull();
    const writer = new TripleStoreAsyncPromoteQueue(inner, { now: () => NOW + 50, idGenerator: () => 'waiting' });
    await writer.recordCommitMarker('short', 'other:short:t', 'swmInserted');
    await writer.succeed('short', 'other:short:t', { promotedCount: 1, succeededAt: NOW + 50, gossipMessageSize: 100 });
    await writer.enqueue(row({ id: 'waiting', state: 'queued' }).request);
    setNow(NOW + 100);
    expect((await queue.claimNext('watcher'))?.jobId).toBe('waiting');
  });

  it('checks expiry inside the idle window with no intervening store write', async () => {
    const { queue, inner, setNow } = await seeded([{ id: 'short', state: 'running', leaseExpiresAt: NOW + 50 }]);
    queue.workScheduling.attachScheduler({ onWorkAvailable() {} });
    expect(await queue.claimNext('watcher')).toBeNull();
    const read = inner.query.bind(inner);
    let checked = 0;
    inner.query = async (query, options) => {
      if (options?.source === 'publisher.asyncPromote.claimNext.candidates') {
        const rows = expectBindings(await read(`SELECT ?payload WHERE { GRAPH <${DEFAULT_PROMOTE_CONTROL_GRAPH_URI}> {
          ?job <${PROMOTE_PAYLOAD}> ?payload } }`));
        const job = parseJobPayload(rows[0]?.payload);
        expect(job?.state).toBe('queued');
        expect(job?.lease).toBeUndefined();
        checked++;
      }
      return read(query, options);
    };
    setNow(NOW + 49);
    expect(await queue.claimNext('watcher')).toBeNull();
    setNow(NOW + 50);
    expect((await queue.claimNext('watcher'))?.jobId).toBe('short');
    expect(checked).toBe(1);
  });

  it('invalidates idle coverage if a lease is written after SELECT captured the active rows', async () => {
    const { queue, inner } = await seeded([]);
    queue.workScheduling.attachScheduler({ onWorkAvailable() {} });
    const read = inner.query.bind(inner);
    let injected = false;
    inner.query = async (query, options) => {
      const result = await read(query, options);
      if (!injected && options?.source === 'publisher.asyncPromote.claimNext.candidates') {
        injected = true;
        const lease = row({ id: 'late', state: 'running', leaseExpiresAt: NOW });
        await inner.insert(serializeJobRecord(lease, DEFAULT_PROMOTE_CONTROL_GRAPH_URI).jobQuads);
      }
      return result;
    };
    expect(await queue.claimNext('worker')).toBeNull();
    expect(injected).toBe(true);
    expect((await queue.claimNext('worker'))?.jobId).toBe('late');
  });

  it('refreshes the active snapshot when a newly visible lease is recovered', async () => {
    const { queue, inner } = await seeded([]);
    const read = inner.query.bind(inner);
    let scans = 0;
    inner.query = async (query, options) => {
      if (options?.source === 'publisher.asyncPromote.claimNext.candidates' && ++scans === 1) {
        await inner.insert(serializeJobRecord(row({ id: 'late', state: 'running', leaseExpiresAt: NOW }),
          DEFAULT_PROMOTE_CONTROL_GRAPH_URI).jobQuads);
      }
      return read(query, options);
    };
    expect((await queue.claimNext('watcher'))?.jobId).toBe('late');
    expect(scans).toBe(2);
  });

  it('looks once a second at a lease that it cannot end yet', async () => {
    const { queue, inner, recorder, setNow } = await seeded([]);
    queue.workScheduling.attachScheduler({ onWorkAvailable() {} });
    // The answer to this share's write got lost, so the asset may have a job: its lane stays taken.
    const write = inner.replaceSubject.bind(inner);
    inner.replaceSubject = async () => { throw new Error('no answer'); };
    await expect(queue.enqueue(row({ id: 'lost', state: 'queued', name: 'asset' }).request)).rejects.toThrow();
    inner.replaceSubject = write;
    const held = row({ id: 'held', state: 'running', name: 'asset', leaseExpiresAt: NOW });
    await inner.insert(serializeJobRecord(held, DEFAULT_PROMOTE_CONTROL_GRAPH_URI).jobQuads);
    expect(await queue.claimNext('worker')).toBeNull();

    const before = recorder.calls.length;
    for (let poll = 1; poll < 10; poll++) {
      setNow(NOW + poll * 100);
      expect(await queue.claimNext('worker')).toBeNull();
    }
    expect(recorder.calls.slice(before).map(call => call.source)).toEqual([]);
    setNow(NOW + 1_000);
    expect(await queue.claimNext('worker')).toBeNull();
    expect(recorder.calls.length).toBeGreaterThan(before);
  });

  it('uses one active query on a warm poll with no lease due', async () => {
    const { queue, recorder } = await seeded([{ id: 'live', state: 'running' }]);
    await queue.claimNext('worker');
    const before = recorder.calls.length;
    await recorder.mark('claim', () => queue.claimNext('worker'));
    expect(recorder.calls.slice(before).map(call => call.source)).toEqual(['publisher.asyncPromote.claimNext.candidates']);
  });

  it('checks cold leases then reads candidates before writing the claimed job', async () => {
    const { queue, recorder } = await seeded([
      { id: 'job-1', state: 'queued', enqueuedAt: NOW },
      { id: 'job-2', state: 'queued', enqueuedAt: NOW + 1 },
    ]);
    await recorder.mark('claim', () => queue.claimNext('worker'));
    expect(recorder.calls.map((call) => [call.method, call.source])).toEqual([
      ['createGraph', undefined],
      ['query', 'publisher.asyncPromote.recoverExpired'],
      ['query', 'publisher.asyncPromote.claimNext.candidates'],
      ['replaceSubject', 'publisher.asyncPromote.writeJob'],
      ['flush', undefined],
    ]);
  });

  it('checks cold leases and writes nothing when no job is eligible', async () => {
    const { queue, recorder } = await seeded([{ id: 'waiting', state: 'failed_retrying', nextRetryAt: NOW + 10_000 }]);
    expect(await recorder.mark('claim', () => queue.claimNext('worker'))).toBeNull();
    expect(recorder.calls.map((call) => [call.method, call.source])).toEqual([
      ['createGraph', undefined],
      ['query', 'publisher.asyncPromote.recoverExpired'],
      ['query', 'publisher.asyncPromote.claimNext.candidates'],
    ]);
  });
});
