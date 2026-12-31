import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../../../devnet/public-cg-sync-proof/proof.mjs', import.meta.url), 'utf8');
const readers = [/^async function sparql\([\s\S]*?^\}/m, /^async function readSubject\([\s\S]*?^\}/m]
  .map(pattern => source.match(pattern)?.[0]);

test('the public-graph proof names the context graph in every read', async () => {
  assert.ok(readers.every(Boolean), 'execute the proof\'s own readers');
  const asked = [];
  const api = async (node, path, request) => {
    asked.push({ node, path, ...request.body });
    return { ok: true, json: { result: { bindings: [{ g: 'g', p: 'p', o: 'o' }] } } };
  };
  const readSubject = new Function('api', `${readers.join('\n')}\nreturn readSubject;`)(api);
  assert.deepEqual(await readSubject(2, 'token', 'owner/graph', 'urn:s', '_verifiable_memory'), [{ g: 'g', p: 'p', o: 'o' }]);
  const [{ sparql, ...rest }] = asked;
  assert.deepEqual(rest, { node: 2, path: '/api/query', contextGraphId: 'owner/graph', includeContextGraphPartitions: true });
  assert.match(sparql, /GRAPH \?g \{ <urn:s> \?p \?o \} FILTER\(CONTAINS\(STR\(\?g\), "_verifiable_memory"\)\)/);
  // No read goes around those two.
  assert.equal(source.match(/\/api\/query'/g).length, 1);
});

const loading = { ok: false, status: 503, json: { code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true } };
/** The proof's `sparql`, answered by `replies` in turn (the last one repeats). */
function sparqlAnswering(...replies) {
  const calls = [];
  const api = async () => {
    calls.push(1);
    return replies.length > 1 ? replies.shift() : replies[0];
  };
  const pauses = [];
  const read = new Function('api', `${readers[0]}\nreturn sparql;`)(api);
  const ask = options => read(2, 'token', 'owner/graph', 'SELECT', { ...options, pause: async ms => pauses.push(ms) });
  return { ask, calls, pauses };
}

test('a read of a node that has just started is asked again while it says not yet', async () => {
  const answered = sparqlAnswering(loading, loading, { ok: true, status: 200, json: { result: { bindings: [{ n: '1' }] } } });
  assert.deepEqual(await answered.ask({ retryMs: 60_000 }), [{ n: '1' }]);
  assert.deepEqual(answered.pauses, [3000, 3000]);

  const never = sparqlAnswering(loading);
  await assert.rejects(never.ask({ retryMs: 60_000 }), /503 CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE still after 60 s/);
  assert.equal(never.calls.length, 21);

  // Any other read, and any other failure, is not asked twice.
  for (const [reply, options] of [[loading, {}], [{ ok: false, status: 503, json: {} }, { retryMs: 60_000 }],
    [{ ok: false, status: 500, json: { retryable: true } }, { retryMs: 60_000 }]]) {
    const once = sparqlAnswering(reply);
    await assert.rejects(once.ask(options), /sparql on node2: 50[03] /);
    assert.equal(once.calls.length, 1);
  }
});

const watermarkHelpers = [/^function reachedHead\([\s\S]*?^\}/m, /^async function watermarkAtHead\([\s\S]*?^\}$/m]
  .map(pattern => source.match(pattern)?.[0]);
/** The proof's `watermarkAtHead` on a clock that only its own pauses move. */
function follow(first, ...later) {
  const watermarkAtHead = new Function('POLL_MS', `${watermarkHelpers.join('\n')}\nreturn watermarkAtHead;`)(3000);
  let clock = 0;
  let asked = 0;
  const read = async () => {
    asked += 1;
    const next = later.length > 1 ? later.shift() : later[0];
    if (next instanceof Error) throw next;
    return next;
  };
  return watermarkAtHead(read, first, { now: () => clock, pause: async ms => { clock += ms; } })
    .then(mark => ({ ...mark, asked }));
}

test('the proof follows the watermark until it reaches the head, for a minute at most', async () => {
  assert.ok(watermarkHelpers.every(Boolean), 'execute the proof\'s own wait');
  const behind = { status: 'pending', headOrdinal: 1, watermarkAfter: 0, unresolvedOrdinals: 0 };
  const there = { status: 'current', headOrdinal: 1, watermarkAfter: 1, unresolvedOrdinals: 0 };

  assert.deepEqual(await follow(there, behind), { ...there, watermarkAdvanced: true, waitedMs: 0, asked: 0 });
  assert.deepEqual(await follow(behind, behind, new Error('busy'), there),
    { ...there, watermarkAdvanced: true, waitedMs: 9000, asked: 3 });
  const stuck = await follow(behind, behind);
  assert.deepEqual([stuck.watermarkAdvanced, stuck.waitedMs, stuck.asked], [false, 60_000, 20]);
  const unresolved = await follow(behind, { ...there, unresolvedOrdinals: 1 });
  assert.equal(unresolved.watermarkAdvanced, false);
});
