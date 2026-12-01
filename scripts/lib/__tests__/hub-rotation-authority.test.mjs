// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { captureAuthorityTargets, observeAuthorityTargets } from '../qa/hub-rotation-authority.mjs';
const good = { status: 200, body: { resultComplete: true, result: { type: 'bindings', bindings: [{ n: '0' }] } } };
const unavailable = { status: 503, body: { code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true } };
const denied = { status: 403, body: { code: 'QUERY_ACCESS_DENIED' } };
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
});

test('does not accept an empty or unreadable baseline as a passing probe', async () => {
  await assert.rejects(captureAuthorityTargets(async () => ({ status: 200, body: { contextGraphs: [] } }), [1]), /no readable registered/);
  await assert.rejects(captureAuthorityTargets(async () => unavailable, [1]), /cannot establish/);
  await assert.rejects(observeAuthorityTargets([], async () => good), /Missing or invalid/);
});

test('continues through the whole delayed-failure window and permits only early typed settling', async () => {
  const timer = clock(); let calls = 0;
  await observeAuthorityTargets(targets, async () => { calls++; return timer.now() < 20 ? unavailable : good; }, timer);
  assert.equal(timer.now(), 180);
  assert.equal(calls, 37);
});

test('detects authority lost minutes after an initially healthy rotation', async () => {
  const timer = clock();
  await assert.rejects(observeAuthorityTargets(targets, async () => timer.now() < 165 ? good : unavailable, timer), /lost readable authority/);
  assert.equal(timer.now(), 165);
});

for (const reply of [denied, { status: 200, body: {} },
  { status: 200, body: { ...good.body, error: 'bad' } },
  { status: 200, body: { ...good.body, resultComplete: false } },
  { status: 200, body: { ...good.body, result: { type: 'bindings', bindings: [{ n: 'garbage' }] } } }, { status: 503, body: { code: 'OTHER', retryable: true } }]) {
  test(`never converts ${reply.status}/${reply.body.code ?? 'malformed'} into a settling or absent graph`, async () => {
    await assert.rejects(observeAuthorityTargets(targets, async () => reply, clock()), /lost readable authority/);
  });
}

test('retains each baseline target even when a later listing would omit it', async () => {
  const requested = [];
  await observeAuthorityTargets(targets, async (_node, route, body) => {
    requested.push([route, body.contextGraphId]); return good;
  }, clock());
  assert.ok(requested.every(([route, id]) => route === '/api/query/bounded' && id === 'registered'));
});
