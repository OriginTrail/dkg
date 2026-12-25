import assert from 'node:assert/strict';
import test from 'node:test';
import { createObservation, shareAdmission } from '../member-sharing/observation.mjs';
import { createReport } from '../member-sharing/report.mjs';

const LABEL = 'urn:issue3251:label';
const answer = rows => {
  const body = { result: { bindings: rows } };
  return { status: 200, json: body, text: JSON.stringify(body) };
};
const until = async (condition, ms = 2000) => {
  for (const end = Date.now() + ms; !condition() && Date.now() < end;) await new Promise(resolve => { setTimeout(resolve, 10); });
  return condition();
};

test('the two reads of a pair are made at once, and each keeps the time it completed', async () => {
  // Every query waits until the test answers it.
  const asked = [];
  const devnet = { api: (node, method, path, body) => new Promise(resolve => { asked.push({ kind: body.view ? 'view' : 'partitions', at: Date.now(), resolve }); }) };
  const io = createObservation(devnet, { boundMs: 60_000, definitionMs: 90_000, syncedMs: 90_000, stamp: 'S', predicate: LABEL });
  const record = { graph: { id: 'g', resolved: 'g' }, sub: null, subject: 'urn:issue3251:S:1', value: 'owner live root (1)', doneAt: Date.now(), error: null };
  const handle = io.watch([{ caseId: 1, record, node: { number: 8, label: 'node8 (member1)' } }]);
  const [pair] = handle.pairs;
  // Both reads are asked before either answers.
  assert.ok(await until(() => asked.length === 2), `asked: ${asked.map(read => read.kind).join(', ')}`);
  assert.deepEqual(asked.map(read => read.kind).sort(), ['partitions', 'view']);
  // The cross-partition read answers first; the view is still outstanding and does not hold it back.
  asked.find(read => read.kind === 'partitions').resolve(answer([{ g: 'did:dkg:context-graph:g/_shared_memory/0xauthor/1', p: LABEL, o: '"owner live root (1)"' }]));
  assert.ok(await until(() => pair.progress.partitions !== null));
  assert.equal(pair.progress.view, null);
  await new Promise(resolve => { setTimeout(resolve, 30); });
  asked.find(read => read.kind === 'view').resolve(answer([{ p: LABEL, o: '"owner live root (1)"' }]));
  await handle.done;
  assert.ok(pair.progress.view > pair.progress.partitions, JSON.stringify(pair.progress));
  // A read that found the write is not made again.
  assert.equal(asked.length, 2);
});

test('a slow read of one kind does not hold back the retries of the other (the example of the review)', async () => {
  // A 4 s bound. The view answers empty at first and holds the write from 100 ms on; the cross-partition read
  // takes 2.5 s to answer.
  const start = Date.now();
  const asked = [];
  const devnet = {
    async api(node, method, path, body) {
      const kind = body.view ? 'view' : 'partitions';
      asked.push(kind);
      if (kind === 'view') return answer(Date.now() - start >= 100 ? [{ p: LABEL, o: '"owner live root (1)"' }] : []);
      await new Promise(resolve => { setTimeout(resolve, 2500); });
      return answer([{ g: 'did:dkg:context-graph:g/_shared_memory/0xauthor/1', p: LABEL, o: '"owner live root (1)"' }]);
    },
  };
  const io = createObservation(devnet, { boundMs: 4_000, definitionMs: 90_000, syncedMs: 90_000, stamp: 'S', predicate: LABEL });
  const record = { graph: { id: 'g', resolved: 'g' }, sub: null, subject: 'urn:issue3251:S:1', value: 'owner live root (1)', doneAt: start, error: null };
  const handle = io.watch([{ caseId: 1, record, node: { number: 8, label: 'node8 (member1)' } }]);
  await handle.done;
  const { progress } = handle.pairs[0];
  // The view was asked again 2 s later, while the cross-partition read was still out; both hold within the bound.
  // Node runs timers on its loop clock, and the observation stamps reads with Date.now(): the 2.5 s timer can end
  // a millisecond or so early on that clock (seen in CI as 2499), so the slow read's lower bound allows for that.
  const TIMER_SLACK_MS = 50;
  assert.ok(progress.view !== null && progress.view < 2500, JSON.stringify(progress));
  assert.ok(progress.partitions !== null && progress.partitions >= 2500 - TIMER_SLACK_MS && progress.partitions < 4000,
    JSON.stringify(progress));
  assert.ok(progress.partitions > progress.view, JSON.stringify(progress));
  assert.deepEqual(asked, ['view', 'partitions', 'view']);
});

/**
 * A node API for writes: the asset is accepted or refused (a write to an
 * unknown graph) as `accepts(node, sub)` says, the share job succeeds at
 * once, and the listing never shows the graph's definition.
 */
const writesApi = accepts => async (node, method, path, body) => {
  const reply = (status, json) => ({ status, json, text: JSON.stringify(json) });
  if (path === '/api/knowledge-assets') {
    return accepts(node, body.subGraphName ?? null) ? reply(201, { created: body.name }) : reply(404, { error: 'Unknown contextGraphId', code: 'CONTEXT_GRAPH_NOT_FOUND' });
  }
  if (path.endsWith('/swm/share-async')) return reply(200, { jobId: 'job-1' });
  if (path.startsWith('/api/knowledge-assets/swm/share-jobs/')) return reply(200, { state: 'succeeded' });
  if (path === '/api/context-graph/list') return reply(200, { contextGraphs: [{ id: 'g', subscribed: true, synced: false }] });
  throw new Error(`unexpected ${method} ${path}`);
};

test('the observation layer keeps each member\'s history with the definition; a refused write fails whatever that history', async () => {
  // Neither member is seen holding the definition while its subscription is observed. Member 1 then obtains it:
  // the node accepts its root write. It loses it again before its sub-graph write, which is refused as a write to
  // an unknown graph. Member 2 never obtains it: both of its writes are refused. Member 3's subscription was never
  // observed, and its write is refused.
  const owner = { number: 7, role: 'owner', label: 'node7 (owner)', member: false };
  const member1 = { number: 8, role: 'member1', label: 'node8 (member1)', member: true };
  const member2 = { number: 9, role: 'member2', label: 'node9 (member2)', member: true };
  const member3 = { number: 10, role: 'member3', label: 'node10 (member3)', member: true };
  const graph = { key: 'registered', id: 'g', resolved: 'g', registered: true, private: false };
  const accepts = (node, sub) => node.number === 8 && sub === null;
  const io = createObservation({ api: writesApi(accepts) }, { boundMs: 60_000, definitionMs: 20, syncedMs: 20, stamp: 'S', predicate: LABEL });
  for (const member of [member1, member2]) {
    const observed = await io.observeSubscription(member, graph, Date.now()).done;
    assert.equal(observed.definedAt, null);
    assert.equal(io.definitionSeen(member, graph), false);
  }
  assert.equal(io.definitionSeen(member3, graph), undefined);
  const records = [];
  for (const [author, sub] of [[member1, null], [member1, 's'], [member2, null], [member2, 's'], [member3, null]]) {
    records.push(await io.write(author, graph, sub, `${author.role} live ${sub ? 'sub-graph' : 'root'}`));
  }
  assert.equal(io.definitionSeen(member1, graph), true);
  assert.equal(io.definitionSeen(member2, graph), false);
  // The report judges each write on a snapshot of its author's history taken when it judges it.
  const lines = [];
  const report = createReport({ 7: 'registered' }, { print: line => lines.push(line) });
  for (const record of records) {
    report.reportPair({ caseId: 7, record, node: owner, from: 0, progress: { view: 1_000, partitions: 1_000 }, last: {} },
      { boundMs: 60_000, definitionSeen: io.definitionSeen(record.author, record.graph) });
  }
  const verdict = text => lines.find(line => line.includes(text))?.match(/^ {2}\[(\w+)\]/)?.[1];
  assert.equal(verdict('"member1 live root (1)"'), 'PASS', lines.join('\n'));
  for (const write of ['"member1 live sub-graph (2)"', '"member2 live root (3)"', '"member2 live sub-graph (4)"', '"member3 live root (5)"']) {
    assert.equal(verdict(write), 'FAIL', lines.join('\n'));
  }
});

/** The node's answers to a share it could not confirm in time (with the job it names) and to one it did not admit. */
const unconfirmed = jobId => {
  const json = {
    code: 'PROMOTE_ADMISSION_UNAVAILABLE', error: 'Async share admission could not be confirmed', retryable: true,
    admissionScope: 'async_promote_job', phase: 'persist', admissionOutcome: 'indeterminate', jobId,
    statusPath: `/api/knowledge-assets/swm/share-jobs/${jobId}`, recovery: 'Poll this job ID; do not resend.',
  };
  return { status: 503, json, text: JSON.stringify(json), retryAfter: '1' };
};
const notAdmitted = (() => {
  const json = {
    code: 'PROMOTE_ADMISSION_UNAVAILABLE', error: 'Async share admission could not be confirmed', retryable: true,
    admissionScope: 'async_promote_job', phase: 'lock', admissionOutcome: 'not_admitted',
  };
  return { status: 503, json, text: JSON.stringify(json), retryAfter: '0' };
})();
const reply = (status, json) => ({ status, json, text: JSON.stringify(json), retryAfter: null });

/**
 * A node API for one asset: it is created, each share is answered with the
 * next of `shares`, and each read of a job with the next of `views` (the last
 * one again once they run out). `sent` keeps every request, and `shareTimes`
 * when each share was sent.
 */
function shareApi(shares, views) {
  const sent = [];
  const shareTimes = [];
  let read = 0;
  const api = async (node, method, path, body) => {
    sent.push(`${method} ${path}`);
    if (path === '/api/knowledge-assets') return reply(201, { created: body.name });
    if (path.endsWith('/swm/share-async')) {
      shareTimes.push(Date.now());
      return shares.shift();
    }
    if (path.startsWith('/api/knowledge-assets/swm/share-jobs/')) return views[Math.min(read++, views.length - 1)];
    if (path === '/api/context-graph/list') return reply(200, { contextGraphs: [] });
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { api, sent, shareTimes, shares: () => sent.filter(request => request.endsWith('/swm/share-async')), jobReads: () => sent.filter(request => request.includes('/share-jobs/')) };
}
const config = { boundMs: 60_000, definitionMs: 20, syncedMs: 20, stamp: 'S', predicate: LABEL };
const owner = { number: 7, role: 'owner', label: 'node7 (owner)', member: false };
const asset = { contextGraphId: 'g', name: 'i3251-s-20', subGraphName: 's', quads: [] };

test('an answer to a share names an admitted job, one the node could not confirm, one it did not admit, or none', () => {
  assert.equal(shareAdmission(reply(200, { jobId: 'job-1' })), 'admitted');
  assert.equal(shareAdmission(reply(200, {})), null);
  // The asset has a job already: the one to follow. Another 409 names none.
  assert.equal(shareAdmission(reply(409, { existingJobId: 'job-9' })), 'admitted');
  assert.equal(shareAdmission(reply(409, { error: 'conflict' })), null);
  assert.equal(shareAdmission(unconfirmed('job-2')), 'indeterminate');
  assert.equal(shareAdmission(notAdmitted), 'not_admitted');
  // The same 503 without the job it says it could not confirm, or not marked retryable, or another 503: no job, no resend.
  assert.equal(shareAdmission({ ...unconfirmed('job-3'), json: { ...unconfirmed('job-3').json, jobId: undefined } }), null);
  assert.equal(shareAdmission({ ...notAdmitted, json: { ...notAdmitted.json, retryable: false } }), null);
  assert.equal(shareAdmission(reply(503, { code: 'STORE_UNAVAILABLE', retryable: true })), null);
  assert.equal(shareAdmission({ status: 0, json: null, text: 'fetch failed', retryAfter: null }), null);
});

test('a share the node could not confirm in time is followed through its job and never sent again', async () => {
  // The job is not found at first (its record is still being written), then runs, then succeeds.
  const node = shareApi([unconfirmed('job-20')], [reply(404, { error: 'Promote job not found: job-20' }), reply(200, { state: 'running' }), reply(200, { state: 'succeeded' })]);
  const io = createObservation({ api: node.api }, config);
  const outcome = await io.createAndShare(owner, asset, { createTimeoutMs: 1_000, jobTimeoutMs: 2_000, pollMs: 10 });
  assert.equal(outcome.error, undefined, outcome.error);
  assert.equal(typeof outcome.doneAt, 'number');
  assert.deepEqual([outcome.admission, outcome.jobId], ['indeterminate', 'job-20']);
  assert.equal(node.shares().length, 1, node.sent.join('\n'));
  assert.deepEqual(node.jobReads(), Array(3).fill('GET /api/knowledge-assets/swm/share-jobs/job-20'));
  // A write keeps it, and its pairs say so whatever they find.
  const write = shareApi([unconfirmed('job-21')], [reply(200, { state: 'succeeded' })]);
  const record = await createObservation({ api: write.api }, config).write(owner, { id: 'g', resolved: 'g' }, 's', 'owner while member2 is busy, sub-graph');
  assert.deepEqual([record.error, record.admission, typeof record.doneAt], [null, 'indeterminate', 'number']);
});

test('a share whose unconfirmed job never ends fails the write, naming the job', async () => {
  const node = shareApi([unconfirmed('job-30')], [reply(404, { error: 'Promote job not found: job-30' })]);
  const outcome = await createObservation({ api: node.api }, config).createAndShare(owner, asset, { createTimeoutMs: 1_000, jobTimeoutMs: 50, pollMs: 10 });
  assert.match(outcome.error, /^the node could not confirm the share in time \(job job-30\), and the share job ended unfinished: HTTP 404 /);
  assert.deepEqual([outcome.admission, outcome.jobId, outcome.doneAt], ['indeterminate', 'job-30', undefined]);
  assert.equal(node.shares().length, 1);
  // A job that ran and failed reads as before, with the job named.
  const failed = shareApi([unconfirmed('job-31')], [reply(200, { state: 'failed', lastError: { message: 'store closed' } })]);
  const ended = await createObservation({ api: failed.api }, config).createAndShare(owner, asset, { createTimeoutMs: 1_000, jobTimeoutMs: 1_000, pollMs: 10 });
  assert.equal(ended.error, 'the node could not confirm the share in time (job job-31), and the share job ended failed: {"message":"store closed"}');
});

test('a share the node did not admit is sent again after its Retry-After, while the job time lasts', async () => {
  const node = shareApi([notAdmitted, reply(200, { jobId: 'job-40' })], [reply(200, { state: 'succeeded' })]);
  const started = Date.now();
  const outcome = await createObservation({ api: node.api }, config).createAndShare(owner, asset, { createTimeoutMs: 1_000, jobTimeoutMs: 5_000, pollMs: 10 });
  assert.equal(outcome.error, undefined, outcome.error);
  assert.equal(outcome.admission, undefined);
  assert.equal(node.shares().length, 2);
  // The first resend waits 1 s (the node asked for none longer).
  assert.ok(Date.now() - started >= 950, `${Date.now() - started} ms`);
  // A share sent again can meet the job of the first: that job is followed.
  const running = shareApi([notAdmitted, reply(409, { existingJobId: 'job-44' })], [reply(200, { state: 'succeeded' })]);
  const met = await createObservation({ api: running.api }, config).createAndShare(owner, asset, { createTimeoutMs: 1_000, jobTimeoutMs: 5_000, pollMs: 10 });
  assert.equal(met.error, undefined, met.error);
  assert.deepEqual(running.jobReads(), ['GET /api/knowledge-assets/swm/share-jobs/job-44']);
  // A node that asks for longer than the 1 s back-off gets its wait: the share goes again only after 2 s.
  const patient = shareApi([{ ...notAdmitted, retryAfter: '2' }, reply(200, { jobId: 'job-42' })], [reply(200, { state: 'succeeded' })]);
  const waited = await createObservation({ api: patient.api }, config).createAndShare(owner, asset, { createTimeoutMs: 1_000, jobTimeoutMs: 5_000, pollMs: 10 });
  assert.equal(waited.error, undefined, waited.error);
  assert.equal(patient.shareTimes.length, 2);
  assert.ok(patient.shareTimes[1] - patient.shareTimes[0] >= 1_950, `${patient.shareTimes[1] - patient.shareTimes[0]} ms between the shares`);
  // A wait the node asks for that does not fit in the time left ends there, although the 1 s back-off would fit.
  const tooLong = shareApi([{ ...notAdmitted, retryAfter: '3' }, reply(200, { jobId: 'job-43' })], [reply(200, { state: 'succeeded' })]);
  const stands = await createObservation({ api: tooLong.api }, config).createAndShare(owner, asset, { createTimeoutMs: 1_000, jobTimeoutMs: 2_000, pollMs: 10 });
  assert.match(stands.error, /^the share was not accepted: HTTP 503 \{"code":"PROMOTE_ADMISSION_UNAVAILABLE"/);
  assert.equal(tooLong.shareTimes.length, 1);
  // With no time left for the wait, the answer stands: nothing is sent again.
  const short = shareApi([notAdmitted, reply(200, { jobId: 'job-41' })], [reply(200, { state: 'succeeded' })]);
  const refused = await createObservation({ api: short.api }, config).createAndShare(owner, asset, { createTimeoutMs: 1_000, jobTimeoutMs: 500, pollMs: 10 });
  assert.match(refused.error, /^the share was not accepted: HTTP 503 \{"code":"PROMOTE_ADMISSION_UNAVAILABLE"/);
  assert.equal(short.shares().length, 1);
  // Any other refusal stands at once.
  const other = shareApi([reply(503, { code: 'STORE_UNAVAILABLE', retryable: true })], []);
  const busy = await createObservation({ api: other.api }, config).createAndShare(owner, asset, { createTimeoutMs: 1_000, jobTimeoutMs: 5_000, pollMs: 10 });
  assert.match(busy.error, /^the share was not accepted: HTTP 503 /);
  assert.equal(other.shares().length, 1);
});
