// SPDX-License-Identifier: Apache-2.0
import { PromoteAdmissionCoordinator } from '../src/promote-admission.js';
import { probeInspections } from './_helpers/promote-inspection-probe.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OxigraphStore, type TripleStore } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncPromoteQueue } from '../src/async-promote-queue-impl.js';
import { type AsyncPromoteQueueConfig } from '../src/async-promote-queue-types.js';
import { DEFAULT_PROMOTE_CONTROL_GRAPH_URI, PROMOTE_ENQUEUED_AT, PROMOTE_STATE, PROMOTE_PAYLOAD, expectBindings, integer, jobSubject, serializeJobRecord } from '../src/async-promote-queue-utils.js';
import { isAutomaticallyRecoverablePostCommitFailure } from '../src/async-promote-recovery-policy.js';
import { POST_COMMIT_MARKERS } from '../src/promote-replay-reader.js';
import { PROMOTE_POST_COMMIT_FAILURE_MESSAGE } from '../src/promote-replay-safety.js';
import { POST_COMMIT_ERRORS, expectedSweep, failedPopulation, tiedContenders } from './_helpers/share-listing-models.js';
import { ROW_NOW as NOW, deleteShareRow, mulberry32, putShareRow, readEveryShareJob, seedShareRows, shareRow, type ShareRowSpec } from './_helpers/share-job-rows.js';
import { tapStore } from './_helpers/store-tap.js';

const stores: OxigraphStore[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const store of stores.splice(0)) await store.close(); });

function openStore(): OxigraphStore { const store = new OxigraphStore(); stores.push(store); return store; }

function queueOver(store: TripleStore, config: Partial<AsyncPromoteQueueConfig> = {}, clock = NOW) {
  let now = clock;
  const queue = new TripleStoreAsyncPromoteQueue(store, { now: () => now, claimTokenGenerator: () => 't', backoff: () => 1_000, idGenerator: () => `gen-${now}`, ...config });
  return { queue, setNow: (value: number) => { now = value; } };
}

async function seeded(specs: readonly ShareRowSpec[], config: Partial<AsyncPromoteQueueConfig> = {}) {
  const store = openStore();
  await seedShareRows(store, specs);
  return { store, ...queueOver(store, config) };
}

describe('the post-commit sweep reads only its candidates and decides them as before', () => {
  const { code, other } = POST_COMMIT_ERRORS;

  it.each(Array.from({ length: 16 }, (_, seed) => seed))('produces the events and the final rows of the previous sweep, generated population %i', async (seed) => {
    const rand = mulberry32(7_000 + seed);
    const specs = failedPopulation(rand, seed % 4 === 0 ? 160 : 40 + Math.floor(rand() * 60)); // 160 spans several sweep pages
    const { queue, store, setNow } = await seeded(specs);
    const now = NOW + 123_456;
    setNow(now);
    const expected = expectedSweep(specs, now);
    expect(expected.events.length).toBeGreaterThan(0);
    expect(await queue.recoverPostCommitFailures()).toEqual(expected.events);
    const stored = new Map((await readEveryShareJob(store)).map((job) => [job.jobId, job]));
    for (const [id, job] of expected.finals) expect(stored.get(id), `seed ${seed} ${id}`).toEqual(JSON.parse(JSON.stringify(job)));
    expect(await queue.recoverPostCommitFailures()).toEqual([]); // nothing left to decide
  });

  it('has a pre-filter that no job the recovery policy accepts can fail: every such payload names the code or the message', () => {
    const rand = mulberry32(4_242);
    let accepted = 0;
    for (const spec of failedPopulation(rand, 2_000)) {
      const job = shareRow(spec);
      if (!isAutomaticallyRecoverablePostCommitFailure(job)) continue;
      accepted++;
      expect(POST_COMMIT_MARKERS.some((marker) => JSON.stringify(job).includes(marker)), spec.id).toBe(true);
    }
    expect(accepted).toBeGreaterThan(100);
    // A message JSON would escape is still matched through its escaped spelling.
    expect(POST_COMMIT_MARKERS).toContain(JSON.stringify(PROMOTE_POST_COMMIT_FAILURE_MESSAGE).slice(1, -1));
  });

  it('reads one page per fifty candidates and no failed job that names neither marker', async () => {
    const tapped = tapStore(openStore());
    const specs: ShareRowSpec[] = [];
    for (let i = 0; i < 130; i++) specs.push({ id: `pc-${String(i).padStart(3, '0')}`, state: 'failed', enqueuedAt: NOW + i, name: `a-${i}`, lastError: code, attemptCount: 1, maxRetries: 3 });
    for (let i = 0; i < 400; i++) specs.push({ id: `x-${i}`, state: i % 2 ? 'failed' : 'succeeded', enqueuedAt: NOW - 10_000 + i, lastError: other });
    await seedShareRows(tapped.store, specs);
    const { queue } = queueOver(tapped.store);
    tapped.calls.length = 0;
    expect(await queue.recoverPostCommitFailures()).toHaveLength(130);
    const reads = tapped.calls.filter((call) => call.source === 'publisher.asyncPromote.recoverPostCommit');
    expect(reads).toHaveLength(3); // 50 + 50 + 30
    expect(reads[0]!.text).toContain('LIMIT 51');
    expect(reads[0]!.text).toContain('VALUES ?state { "failed" }');
    expect(reads[0]!.text).toContain('CONTAINS(STR(?payload), "PROMOTE_POST_COMMIT_FAILURE")');
    expect(reads[0]!.text).not.toMatch(/OFFSET/i);
    expect(reads.every((call) => call.options?.controlQueue === 'share')).toBe(true);
    expect(tapped.calls.some((call) => call.source === 'publisher.asyncPromote.list')).toBe(false);
    // Its candidates are then decided 50 at a time, each in a hold of its own that reads the rows it is about to judge by subject.
    const decided = tapped.calls.filter((call) => call.source === 'publisher.asyncPromote.recoverPostCommit.payloads');
    expect(decided.map((call) => [...call.text!.matchAll(/<urn:dkg:promote-queue:job:[^>]+>/g)].length)).toEqual([50, 50, 30]);
    expect(decided.every((call) => call.options?.controlQueue === 'share')).toBe(true);
  });

  const failed = (id: string, at: number, over: Partial<ShareRowSpec> = {}): ShareRowSpec =>
    ({ id, state: 'failed', enqueuedAt: NOW + at, lastError: code, attemptCount: 1, maxRetries: 3, ...over });
  const sweepOf = async (specs: readonly ShareRowSpec[]) => {
    const { queue, store, setNow } = await seeded(specs);
    const now = NOW + 77_000;
    setNow(now);
    return { queue, store, now, expected: expectedSweep(specs, now) };
  };
  const storedAs = async (store: TripleStore, id: string) => (await readEveryShareJob(store)).find((job) => job.jobId === id)!;

  describe('decides its candidates in the queue\'s own order, ties included', () => {
    it('requeues the localeCompare-first of two tied jobs that share an assertion and defers the other, though code point order puts it second', async () => {
      // 'a' < 'B' by locale, 'B' < 'a' by code point: the order the previous sweep decided in (comparePromoteJobs) is what picks the winner.
      expect('a'.localeCompare('B')).toBeLessThan(0);
      const specs = [failed('B', 10, { name: 'asset' }), failed('a', 10, { name: 'asset' })];
      const { queue, store, now } = await sweepOf(specs);
      expect(await queue.recoverPostCommitFailures()).toEqual([{ jobId: 'a', action: 'requeued', attempt: 1, maxAttempts: 3, nextRetryAt: now + 1_000 }]);
      expect(await storedAs(store, 'a')).toMatchObject({ state: 'failed_retrying' });
      expect(await storedAs(store, 'B')).toEqual(shareRow(specs[0]!)); // deferred: untouched, left for a later sweep
    });

    it.each([0, 1, 2, 25, 49])('decides a block of 120 tied jobs exactly as the previous sweep did when %i earlier candidates put the first page boundary inside it', async (earlier) => {
      // 120 recoverable jobs at one enqueue time, three to an assertion, behind `earlier` jobs of their own: the page boundaries (every 50 candidates) cut through tied jobs and assertions.
      const specs = [...Array.from({ length: earlier }, (_, i) => failed(`early-${i}`, -1_000 + i, { name: `early-asset-${i}` })), ...tiedContenders(mulberry32(90 + earlier), 120)];
      const { queue, store, expected } = await sweepOf(specs);
      // Not vacuous: in some assertion the job the locale order picks is not the one code point order picks.
      const winner = (group: readonly ShareRowSpec[], order: (a: string, b: string) => number) => [...group].sort((x, y) => order(x.id, y.id))[0]!.id;
      const groups = new Map<string, ShareRowSpec[]>();
      for (const spec of specs.filter((spec) => spec.id.includes('-tie'))) groups.set(spec.name!, [...(groups.get(spec.name!) ?? []), spec]);
      const differing = [...groups.values()].filter((group) => winner(group, (a, b) => a.localeCompare(b)) !== winner(group, (a, b) => (a < b ? -1 : 1)));
      expect(differing.length).toBeGreaterThan(3);
      expect(expected.events).toHaveLength(earlier + 40);
      expect(await queue.recoverPostCommitFailures()).toEqual(expected.events);
      const stored = new Map((await readEveryShareJob(store)).map((job) => [job.jobId, job]));
      for (const [id, job] of expected.finals) expect(stored.get(id), id).toEqual(JSON.parse(JSON.stringify(job)));
    });

    it('orders a failed row that carries a retry time by that time, as the previous sweep did, not by its enqueue time', async () => {
      // The queue never leaves a retry time on a failed row, but the payload format allows it (an older release, a repaired record). X was enqueued first and is due at +1000; Y is due at +500.
      const specs = [failed('X', 1, { name: 'asset', nextRetryAt: NOW + 1_000 }), failed('Y', 500, { name: 'asset' })];
      const { queue, store, now, expected } = await sweepOf(specs);
      expect(expected.events.map((event) => event['jobId'])).toEqual(['Y']);
      expect(await queue.recoverPostCommitFailures()).toEqual([{ jobId: 'Y', action: 'requeued', attempt: 1, maxAttempts: 3, nextRetryAt: now + 1_000 }]);
      expect(await storedAs(store, 'X')).toEqual(shareRow(specs[0]!));
      expect(await storedAs(store, 'Y')).toMatchObject({ state: 'failed_retrying' });
    });

    it.each(['discovery', 'decision'])('bounds disputed payloads and observes a conflict at %s', async phase => {
      const raw = openStore();
      const graph = DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
      const subject = jobSubject('disputed');
      const alternatives = Array.from({ length: 80 }, (_, index) =>
        serializeJobRecord(shareRow(failed('disputed', 3, { name: 'alternate-' + index, lastError: other })), graph)
          .jobQuads.find(quad => quad.predicate === PROMOTE_PAYLOAD)!);
      await seedShareRows(raw, [failed('disputed', 1), failed('valid', 2)]);
      if (phase === 'discovery') await raw.insert(alternatives);
      const states = Array.from({ length: 7 }, (_, n) => ({
        graph, subject, predicate: PROMOTE_STATE, object: JSON.stringify('unexpected-' + n),
      }));
      if (phase === 'discovery') await raw.insert(states);
      const sizes: number[] = [];
      const intermediate: number[] = [];
      let changed = false;
      const tapped = tapStore(raw, {
        before: async call => {
          if (!call.source?.startsWith('publisher.asyncPromote.recoverPostCommit') || !call.text) return;
          if (!changed && call.source.endsWith('.payloads')) {
            changed = true;
            if (phase === 'discovery') await raw.delete([...alternatives, ...states]);
            else await raw.insert([...alternatives, ...states]);
          }
          // Run the production WHERE before grouping. A join instead of the
          // independent predicate branches would multiply states by payloads.
          const where = call.text.slice(call.text.indexOf('WHERE'), call.text.lastIndexOf('GROUP BY'));
          const rows = expectBindings(await raw.query(`SELECT ?job ?s ?p ${where}`));
          intermediate.push(rows.filter(row => row.job === subject).length);
        },
        after: (call, result) => {
          if (call.source?.startsWith('publisher.asyncPromote.recoverPostCommit') && result.type === 'bindings') {
            sizes.push(result.bindings.length);
          }
          return result;
        },
      });
      const { queue, setNow } = queueOver(tapped.store);
      setNow(NOW + 5_000);
      const seen: unknown[] = [];
      const events = await queue.recoverPostCommitFailures(record => { seen.push(record); });
      expect(changed).toBe(true);
      expect(sizes).toEqual([2, phase === 'discovery' ? 1 : 2]);
      expect(intermediate).toEqual(phase === 'discovery' ? [81 + 8, 0] : [2, 81 + 8]);
      expect(seen).toEqual([{ subject, reason: 'conflicting-states' }]);
      expect(events.map(event => event.jobId)).toEqual(['valid']);
      if (phase === 'decision') await raw.delete(alternatives);
      expect(await storedAs(raw, 'disputed')).toMatchObject({ state: 'failed' });
      expect(await storedAs(raw, 'valid')).toMatchObject({ state: 'failed_retrying' });
    });

    it('inspects both payloads already present before paging and recovers the valid sibling', async () => {
      const raw = openStore();
      const graph = DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
      const subject = jobSubject('conflict');
      await seedShareRows(raw, [failed('conflict', 1, { name: 'first' }), failed('valid', 2)]);
      await raw.insert(serializeJobRecord(shareRow(failed('conflict', 3, { name: 'second' })), graph)
        .jobQuads.filter(q => q.predicate === PROMOTE_PAYLOAD));
      const read = async () => expectBindings(await raw.query(`SELECT ?p ?o WHERE { GRAPH <${graph}> {
        <${subject}> ?p ?o } } ORDER BY ?p ?o`));
      const before = await read();
      expect(before.filter(row => row.p === PROMOTE_PAYLOAD)).toHaveLength(2);
      const { queue, setNow } = queueOver(raw);
      setNow(NOW + 5_000);
      const seen: unknown[] = [];
      const events = await queue.recoverPostCommitFailures(record => { seen.push(record); });
      expect(events.map(event => event.jobId)).toEqual(['valid']);
      expect(seen).toEqual([{ subject, reason: 'conflicting-payloads' }]);
      expect(await read()).toEqual(before);
      expect(await storedAs(raw, 'valid')).toMatchObject({ state: 'failed_retrying' });
    });

    it('reserves the assertion for a discovery-time failure when an older marker match qualifies late', async () => {
      const raw = openStore();
      const name = 'asset-PROMOTE_POST_COMMIT_FAILURE';
      const late = failed('late', 1, { name });
      let replaced = false;
      const tapped = tapStore(raw, { before: async call => {
        if (call.source !== 'publisher.asyncPromote.recoverPostCommit.payloads' || replaced) return;
        replaced = true;
        await putShareRow(raw, late);
      } });
      await seedShareRows(raw, [{ ...late, lastError: other }, failed('qualified', 2, { name })]);
      const { queue } = queueOver(tapped.store);
      expect((await queue.recoverPostCommitFailures()).map(event => event.jobId)).toEqual(['qualified']);
      expect(replaced).toBe(true);
      expect((await storedAs(raw, 'late')).state).toBe('failed');
    });

    it('reports a missing state while skipping complete deletion between holds', async () => {
      const raw = openStore();
      const graph = DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
      const subject = jobSubject('partial');
      const tapped = tapStore(raw, { before: async call => {
        if (call.source !== 'publisher.asyncPromote.recoverPostCommit.payloads') return;
        await raw.deleteByPattern({ graph, subject, predicate: PROMOTE_STATE });
        await deleteShareRow(raw, 'deleted');
      } });
      await seedShareRows(raw, [failed('partial', 1), failed('deleted', 2)]);
      const read = async () => expectBindings(await raw.query(`SELECT ?payload WHERE { GRAPH <${graph}> {
        <${subject}> <${PROMOTE_PAYLOAD}> ?payload } }`));
      const before = await read();
      expect(before).toHaveLength(1);
      const seen: unknown[] = [];
      const { queue } = queueOver(tapped.store);
      expect(await queue.recoverPostCommitFailures(record => { seen.push(record); })).toEqual([]);
      expect(seen).toEqual([{ subject, reason: 'state-mismatch' }]);
      expect(await read()).toEqual(before);
    });

    it('tracks each replay observer independently across repeated sweeps', async () => {
      const { store, queue } = await sweepOf([failed('disputed', 1)]);
      const subject = jobSubject('disputed');
      await store.insert([{ subject, graph: DEFAULT_PROMOTE_CONTROL_GRAPH_URI, predicate: PROMOTE_STATE, object: '"queued"' }]);
      const seen: string[] = [];
      const first = () => { seen.push('first'); }, second = () => { seen.push('second'); };
      for (const observer of [first, first, second, second, first]) {
        expect(await queue.recoverPostCommitFailures(observer)).toEqual([]);
      }
      expect(seen).toEqual(['first', 'second']);
      const graph = DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
      await store.deleteByPattern({ subject, graph });
      await queue.recoverPostCommitFailures(first);
      await putShareRow(store, failed('disputed', 1));
      await store.insert([{ subject, graph, predicate: PROMOTE_STATE, object: '"queued"' }]);
      await queue.recoverPostCommitFailures(first);
      await queue.recoverPostCommitFailures(second);
      expect(seen).toEqual(['first', 'second', 'first']);
    });

    it('never lets subject A schedule a late B by naming B in its payload', async () => {
      const raw = openStore();
      const graph = DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
      const subject = jobSubject('A');
      const late = failed('B', 1, { name: 'late' });
      const claimsB = serializeJobRecord(shareRow(late), graph).jobQuads.map(quad => ({ ...quad, subject }));
      await raw.insert(claimsB);
      await seedShareRows(raw, [failed('valid', 2, { name: 'valid' })]);
      let inserted = false;
      const tapped = tapStore(raw, { before: async call => {
        if (call.source !== 'publisher.asyncPromote.recoverPostCommit.payloads' || inserted) return;
        inserted = true;
        await putShareRow(raw, late);
      } });
      const { queue, setNow } = queueOver(tapped.store);
      setNow(NOW + 5_000);
      const seen: unknown[] = [];
      const read = async (id: string) => expectBindings(await raw.query(`SELECT ?p ?o WHERE { GRAPH <${graph}> {
        <${jobSubject(id)}> ?p ?o } } ORDER BY ?p ?o`));
      const before = await read('A');
      const events = await queue.recoverPostCommitFailures(record => { seen.push(record); });
      expect(seen).toEqual([{ subject, reason: 'subject-mismatch' }]);
      expect(events.map(event => event.jobId)).toEqual(['valid']);
      expect(await read('A')).toEqual(before);
      expect(await read('B')).toEqual(before);
      expect((await queue.recoverPostCommitFailures()).map(event => event.jobId)).toEqual(['B']);
    });

    it.each([true, false])('reports a replay dispute outside the lock and preserves both bindings (write fails=%s)', async fails => {
      const raw = openStore();
      const graph = DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
      const subject = jobSubject('disputed');
      const bindings = async () => expectBindings(await raw.query(`SELECT ?p ?o WHERE { GRAPH <${graph}> {
        <${subject}> ?p ?o } } ORDER BY ?p ?o`));
      let before: Awaited<ReturnType<typeof bindings>> = [];
      const tapped = tapStore(raw, { before: async call => {
        if (call.source !== 'publisher.asyncPromote.recoverPostCommit.payloads' || before.length) return;
        const other = shareRow(failed('disputed', 3, { name: 'alternate' }));
        await raw.insert(serializeJobRecord(other, graph).jobQuads.filter(q => q.predicate === PROMOTE_PAYLOAD));
        before = await bindings();
      } });
      await seedShareRows(tapped.store, [failed('disputed', 1, { name: 'original' }), failed('valid', 2)]);
      const { queue, setNow } = queueOver(tapped.store);
      setNow(NOW + 5_000);
      const failure = new Error('sibling replay write failed');
      const probe = probeInspections(queue, fails ? failure : undefined);
      const replay = queue.recoverPostCommitFailures(async record => {
        probe.observe(record);
        throw new Error('observer rejected');
      });
      if (fails) await expect(replay).rejects.toBe(failure);
      else expect((await replay).map(event => event.jobId)).toEqual(['valid']);
      expect(probe.entered).toBe(true);
      expect(probe.seen).toEqual([{ held: false, record: { subject, reason: 'conflicting-payloads' } }]);
      expect(before.filter(row => row.p === PROMOTE_PAYLOAD)).toHaveLength(2);
      expect(await bindings()).toEqual(before);
    });

    it('observes a terminal decision reread even when it cannot be replayed', async () => {
      const raw = openStore();
      const original = failed('finished', 2);
      const done = { ...original, state: 'succeeded' as const, lastError: undefined };
      await seedShareRows(raw, [original]);
      const tapped = tapStore(raw, { before: async call => {
        if (call.source === 'publisher.asyncPromote.recoverPostCommit.payloads') await putShareRow(raw, done);
      } });
      const { queue } = queueOver(tapped.store);
      const observed = vi.spyOn(PromoteAdmissionCoordinator.prototype, 'observe');
      try {
        expect(await queue.recoverPostCommitFailures()).toEqual([]);
        expect(observed.mock.calls.map(([job]) => [job.jobId, job.state])).toEqual([
          ['finished', 'failed'], ['finished', 'succeeded'],
        ]);
        expect(await storedAs(raw, 'finished')).toEqual(shareRow(done));
      } finally { observed.mockRestore(); }
    });

    it('judges a candidate on the row as it is when its turn comes: one that left the failed state since it was found is not touched', async () => {
      const raw = openStore();
      const operator = { ...failed('moved', 2, { name: 'asset-2' }), state: 'queued' as const, lastError: undefined };
      let moved = 0;
      const tapped = tapStore(raw, { before: async (call) => {
        if (call.source !== 'publisher.asyncPromote.recoverPostCommit.payloads') return;
        moved++;
        await putShareRow(raw, operator); // an operator recovered the job after the sweep found it
      } });
      await seedShareRows(tapped.store, [failed('stays', 1, { name: 'asset-1' }), failed('moved', 2, { name: 'asset-2' }), failed('last', 3, { name: 'asset-3' })]);
      const { queue, setNow } = queueOver(tapped.store);
      setNow(NOW + 5_000);
      expect((await queue.recoverPostCommitFailures()).map((event) => event.jobId)).toEqual(['stays', 'last']);
      expect(moved).toBeGreaterThan(0);
      expect(await storedAs(raw, 'moved')).toEqual(shareRow(operator));
    });
  });

  it('reads the clock once per decide turn and not once per sweep: with a moving clock the later turns requeue to a later time (documented)', async () => {
    // The previous sweep read the clock once. Each turn now reads it in its own hold, so a clock that moves between turns stamps their rows later.
    const specs = Array.from({ length: 60 }, (_, i) => failed(`turn-${String(i).padStart(2, '0')}`, i, { name: `turn-asset-${i}` }));
    let moveClock = () => {};
    let turns = 0;
    const tapped = tapStore(openStore(), { after: (call, result) => {
      if (call.source === 'publisher.asyncPromote.recoverPostCommit.payloads' && ++turns === 1) moveClock(); // after the first turn has read its rows and its clock
      return result;
    } });
    await seedShareRows(tapped.store, specs);
    const { queue, setNow } = queueOver(tapped.store);
    const now = NOW + 77_000;
    setNow(now);
    moveClock = () => setNow(now + 500);
    const events = await queue.recoverPostCommitFailures();
    expect(events.map((event) => event.jobId)).toEqual(expectedSweep(specs, now).events.map((event) => event['jobId']));
    expect(events.map((event) => event.nextRetryAt)).toEqual([...Array(50).fill(now + 1_000), ...Array(10).fill(now + 1_500)]);
  });

  describe('a failed record with a second enqueuedAt triple is one candidate (corruption only; the queue never writes one)', () => {
    /** The same job under a second enqueue time: the find pass's key read, which has no `enqueuedAt` in its payload, returns the job once per triple. */
    const withSecondEnqueuedAt = (store: TripleStore, id: string, at: number) =>
      store.insert([{ subject: jobSubject(id), predicate: PROMOTE_ENQUEUED_AT, object: integer(NOW + at), graph: DEFAULT_PROMOTE_CONTROL_GRAPH_URI }]);

    it('judges it once, as the previous sweep did: one event and one final row, not a second requeue of the same job', async () => {
      const specs = [failed('dup', 1, { name: 'asset-1' }), failed('other', 3, { name: 'asset-2' })];
      const { queue, store, expected } = await sweepOf(specs);
      await withSecondEnqueuedAt(store, 'dup', 2);
      expect(expected.events.map((event) => event['jobId'])).toEqual(['dup', 'other']);
      expect(await queue.recoverPostCommitFailures()).toEqual(expected.events);
      expect(await storedAs(store, 'dup')).toEqual(JSON.parse(JSON.stringify(expected.finals.get('dup'))));
      expect(await storedAs(store, 'other')).toEqual(JSON.parse(JSON.stringify(expected.finals.get('other'))));
      expect(await queue.recoverPostCommitFailures()).toEqual([]);
    });

    it('judges it once when its two keys fall on two key pages of the find pass but one decide turn', async () => {
      // Forty-nine failed rows that name the marker without being recoverable (a lookalike message) and the first copy fill the first key page,
      // so the second copy is the first key of the second page, and the two copies are the only candidates: one turn.
      const lookalikes = Array.from({ length: 49 }, (_, i) => failed(`look-${String(i).padStart(2, '0')}`, -1_000 + i, { name: `look-asset-${i}`, lastError: POST_COMMIT_ERRORS.lookalike }));
      const specs = [...lookalikes, failed('dup', 1, { name: 'asset-1' })];
      const tapped = tapStore(openStore());
      await seedShareRows(tapped.store, specs);
      const { queue, setNow } = queueOver(tapped.store);
      const now = NOW + 77_000;
      setNow(now);
      await withSecondEnqueuedAt(tapped.store, 'dup', 2);
      tapped.calls.length = 0;
      expect(await queue.recoverPostCommitFailures()).toEqual(expectedSweep(specs, now).events);
      expect(tapped.calls.filter((call) => call.source === 'publisher.asyncPromote.recoverPostCommit')).toHaveLength(2);
      expect(await storedAs(tapped.store, 'dup')).toMatchObject({ state: 'failed_retrying', attempt: { nextRetryAt: now + 1_000 } });
    });
  });
});
