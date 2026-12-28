// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { captureAuthorityTargets, observeAuthorityTargets } from '../qa/hub-rotation-authority.mjs';
const good = { status: 200, body: { resultComplete: true, result: { type: 'bindings', bindings: [{ n: '0' }] } } };
const unavailable = { status: 503, body: { code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true } };
const denied = { status: 403, body: { code: 'QUERY_ACCESS_DENIED' } };
const outOfTime = { status: 503, body: { code: 'QUERY_DEADLINE_EXCEEDED', retryable: true } };
const targets = [{ node: 1, id: 'registered' }];
function clock() { let time = 0; return { now: () => time, sleep: async ms => { time += ms; }, durationMs: 180, settleMs: 30, intervalMs: 5 }; }

test('captures only initially readable registered graphs and sends a strict bounded query', async () => {
  const seen = [];
  const found = await captureAuthorityTargets(async (node, route, body) => {
    seen.push({ node, route, body });
    if (!body) return { status: 200, body: { contextGraphs: [
      { id: 'registered', onChainId: '5' }, { id: 'private', onChainId: '6' },
      { id: 'local' }, { id: 'unknown-name', onChainId: '7', nameKnown: false },
    ] } };
    return body.contextGraphId === 'private' ? denied : good;
  }, [1]);
  assert.deepEqual(found, targets);
  assert.equal(seen[1].route, '/api/query/bounded');
  assert.equal(seen[1].body.maxRows, 1);
  assert.equal(seen[1].body.view, 'verifiable-memory');
  // A node without verified data for the graph answers this count with its zero row only
  // when the WHERE group needs stored data, so the probe counts a triple pattern.
  assert.match(seen[1].body.sparql, /^SELECT \(COUNT\(\?unbound\) AS \?n\) WHERE \{ \?s <[^>]+> \?o \}$/);
  assert.equal(seen[1].body.mode, 'complete');
});

test('does not accept an empty or unreadable baseline as a passing probe', async () => {
  await assert.rejects(captureAuthorityTargets(async () => ({ status: 200, body: { contextGraphs: [] } }), [1]), /no readable registered/);
  await assert.rejects(captureAuthorityTargets(async () => unavailable, [1]), /cannot establish/);
  await assert.rejects(observeAuthorityTargets([], async () => good), /Missing or invalid/);
});

const listing = { status: 200, body: { contextGraphs: [{ id: 'registered', onChainId: '5' }] } };

test('before the change, asks again while a node pauses its reads', async () => {
  const timer = clock(); let asked = 0;
  const found = await captureAuthorityTargets(async (_node, _route, body) => (
    !body ? listing : ++asked <= 3 ? unavailable : good), [1], timer);
  assert.deepEqual(found, targets);
  assert.equal(asked, 4);
  assert.equal(timer.now(), 15);
});

test('before the change, a graph that stays unreadable stops the probe, and only "ask again" is asked again', async () => {
  const timer = clock();
  await assert.rejects(captureAuthorityTargets(async (_node, _route, body) => (body ? outOfTime : listing), [1], timer),
    /no readable authority before rotation \(HTTP 503 QUERY_DEADLINE_EXCEEDED\)/);
  assert.equal(timer.now(), 30);
  let asked = 0;
  await assert.rejects(captureAuthorityTargets(async (_node, _route, body) => {
    if (!body) return listing;
    asked++; return { status: 500, body: {} };
  }, [1], clock()), /HTTP 500/);
  assert.equal(asked, 1);
});

test('continues through the whole delayed-failure window and permits only early typed settling', async () => {
  const timer = clock(); let calls = 0;
  const lastAskedAgainAt = await observeAuthorityTargets(targets, async () => { calls++; return timer.now() < 20 ? unavailable : good; }, timer);
  assert.equal(lastAskedAgainAt, 15);
  assert.equal(timer.now(), 180);
  assert.equal(calls, 37);
});

test('asks again when a question ran out of its two seconds early on', async () => {
  const timer = clock(); let calls = 0;
  assert.equal(await observeAuthorityTargets(targets, async () => { calls++; return calls === 2 ? outOfTime : good; }, timer), 5);
  assert.equal(timer.now(), 180);
  assert.equal(calls, 37);
});

test('fails when questions still run out of time after the tolerance, and says what the node answered', async () => {
  const timer = clock();
  await assert.rejects(observeAuthorityTargets(targets, async () => outOfTime, timer), /lost readable authority after rotation \(HTTP 503 QUERY_DEADLINE_EXCEEDED, \d+ s after/);
  assert.equal(timer.now(), 30);
});

test('names the status alone when an answer has no code', async () => {
  await assert.rejects(observeAuthorityTargets(targets, async () => ({ status: 500, body: {} }), clock()), /\(HTTP 500, 0 s after/);
});

test('by default waits out the longest first read pause of a node', async () => {
  const { now, sleep } = clock();
  // 60 s plus the 20% spread the node may add to its pause.
  await observeAuthorityTargets(targets, async () => now() < 72_000 ? unavailable : good, { now, sleep });
  assert.equal(now(), 180_000);
});

test('by default waits out a pause that begins a while after the first question, and none after that window', async () => {
  const { now, sleep } = clock();
  const paused = (from, until) => now() >= from && now() < until;
  await observeAuthorityTargets(targets, async () => paused(25_000, 97_000) ? unavailable : good, { now, sleep });
  assert.equal(now(), 180_000);
  const again = clock();
  await assert.rejects(observeAuthorityTargets(targets, async () => (
    again.now() < 20_000 || again.now() >= 95_000 ? unavailable : good), { now: again.now, sleep: again.sleep }), /lost readable authority/);
  assert.equal(again.now(), 95_000);
});

test('a question that ran out of its time does not use up the time for a pause', async () => {
  const { now, sleep } = clock();
  await observeAuthorityTargets(targets, async () => (
    now() === 5_000 ? outOfTime : now() >= 30_000 && now() < 102_000 ? unavailable : good), { now, sleep });
  assert.equal(now(), 180_000);
});

test('a pause of one node does not use up the time of another', async () => {
  const { now, sleep } = clock();
  const asks = { 1: [0, 72_000], 2: [60_000, 132_000] };
  await observeAuthorityTargets([{ node: 1, id: 'a' }, { node: 2, id: 'b' }], async node => (
    now() >= asks[node][0] && now() < asks[node][1] ? unavailable : good), { now, sleep });
  assert.equal(now(), 180_000);
});

test('before the change, a pause that begins at a later graph gets its whole time', async () => {
  const { now, sleep } = clock();
  const ids = ['a', 'b', 'c'];
  let asked = 0;
  const found = await captureAuthorityTargets(async (_node, _route, body) => {
    if (!body) return { status: 200, body: { contextGraphs: ids.map((id, index) => ({ id, onChainId: String(index + 1) })) } };
    if (body.contextGraphId === 'a' && asked++ < 5) return outOfTime;
    return body.contextGraphId === 'c' && now() < 100_000 ? unavailable : good;
  }, [1], { now, sleep });
  assert.deepEqual(found.map(({ id }) => id), ids);
});

test('by default fails a 503 that outlasts the read pause and its margin', async () => {
  const { now, sleep } = clock();
  await assert.rejects(observeAuthorityTargets(targets, async () => unavailable, { now, sleep }), /lost readable authority/);
  assert.equal(now(), 90_000);
});

test('detects authority lost minutes after an initially healthy rotation', async () => {
  const timer = clock();
  await assert.rejects(observeAuthorityTargets(targets, async () => timer.now() < 165 ? good : unavailable, timer), /lost readable authority/);
  assert.equal(timer.now(), 165);
});

for (const reply of [denied, { status: 200, body: {} },
  { status: 200, body: { ...good.body, error: 'bad' } },
  { status: 200, body: { ...good.body, resultComplete: false } },
  { status: 200, body: { ...good.body, result: { type: 'bindings', bindings: [{ n: 'garbage' }] } } }, { status: 503, body: { code: 'OTHER', retryable: true } },
  { status: 503, body: { code: 'QUERY_DEADLINE_EXCEEDED' } }]) {
  test(`never converts ${reply.status}/${reply.body.code ?? 'malformed'} into a settling or absent graph`, async () => {
    await assert.rejects(observeAuthorityTargets(targets, async () => reply, clock()), /lost readable authority/);
  });
}

test('retains each baseline target even when a later listing would omit it', async () => {
  const requested = [];
  assert.equal(await observeAuthorityTargets(targets, async (_node, route, body) => {
    requested.push([route, body.contextGraphId]); return good;
  }, clock()), 0);
  assert.ok(requested.every(([route, id]) => route === '/api/query/bounded' && id === 'registered'));
});

for (const mode of ['capture', 'observe']) {
  test(`${mode} overlaps independent nodes, bounds concurrency, and keeps every graph`, async () => {
    const nodes = [1, 2, 3, 4, 5, 6];
    const baseline = nodes.flatMap(node => [{ node, id: 'a' }, { node, id: 'b' }]);
    let active = 0; let peak = 0;
    const started = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const request = async (node, _route, body) => {
      active++; peak = Math.max(peak, active); started.push({ node, id: body?.contextGraphId });
      if (started.length <= 4) await gate;
      active--;
      return body ? good : { status: 200, body: { contextGraphs: [
        { id: 'a', onChainId: '1' }, { id: 'b', onChainId: '2' },
      ] } };
    };
    const run = mode === 'capture' ? captureAuthorityTargets(request, nodes)
      : observeAuthorityTargets(baseline, request, { now: () => 0, durationMs: 0 });
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(started.map(({ node }) => node), [1, 2, 3, 4]);
      assert.equal(active, 4);
    } finally { release(); }
    const result = await run;
    if (mode === 'capture') assert.deepEqual(result, baseline);
    assert.equal(peak, 4);
    assert.deepEqual(started.filter(target => target.id).sort((a, b) => a.node - b.node), baseline);
  });
}

test('classifies each concurrent response against the shared settling deadline', async () => {
  let time = 0;
  await assert.rejects(observeAuthorityTargets([{ node: 1, id: 'a' }, { node: 2, id: 'b' }],
    async node => {
      if (node === 1) { await new Promise(resolve => setImmediate(resolve)); time = 30; return unavailable; }
      return good;
    }, { now: () => time, durationMs: 40, settleMs: 30 }), /node 1.*lost readable authority/);
});
