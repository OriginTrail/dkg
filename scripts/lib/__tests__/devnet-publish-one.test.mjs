// The one publish of the RPC and Hub rotation probes (scripts/lib/devnet-publish-one.mjs).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { minedTransaction, publishLeftovers, publishOne } from '../devnet-publish-one.mjs';

const HASH = `0x${'1'.repeat(64)}`;
const CONTRACT = '0xAbCdef0000000000000000000000000000000001';
const shared = { swmShared: true, publishReady: true };
const confirmed = { status: 'confirmed', txHash: HASH, kaId: '7' };

function run({ asset = {}, create = shared, publish = confirmed, mined = { ok: true, to: CONTRACT.toLowerCase() }, to } = {}) {
  const calls = [];
  const client = {
    createKnowledgeAsset: async (graph, name, body) => { calls.push(['create', graph, name, body.quads.length, ...(body.subGraphName ? [body.subGraphName] : [])]); return create; },
    knowledgeAssetShare: async () => { throw Object.assign(new Error('refused'), { httpStatus: 409, responseBody: { error: 'refused' } }); },
    knowledgeAssetPublish: async (graph, name, options) => {
      calls.push(['publish', graph, name, ...(options.subGraphName ? [options.subGraphName] : [])]);
      if (publish instanceof Error) throw publish;
      return publish;
    },
  };
  return { calls, result: publishOne({ client, name: 'probe-1', contextGraphId: 'graph', to, receipt: async () => mined, sleep: async () => {}, ...asset }) };
}

test('a confirmed publish counts when its transaction is on the chain, and went to the wanted contract', async () => {
  const good = run({ to: CONTRACT });
  assert.deepEqual(await good.result, { txHash: HASH, to: CONTRACT.toLowerCase(), kaId: '7' });
  assert.deepEqual(good.calls, [['create', 'graph', 'probe-1', 1], ['publish', 'graph', 'probe-1']]);
  await assert.rejects(run({ to: '0x0000000000000000000000000000000000000002' }).result, /went to 0xabcdef.* not to 0x0+2/);
  await assert.rejects(run({ mined: { ok: false, to: null } }).result, /no successful transaction/);
});

test('an asset of a sub-graph is created and published in it, with the content it is given', async () => {
  const quad = { subject: 'urn:x', predicate: 'urn:p', object: '"v"', graph: '' };
  const placed = run({ asset: { subGraphName: 'notes', quads: [quad, quad] } });
  await placed.result;
  assert.deepEqual(placed.calls, [['create', 'graph', 'probe-1', 2, 'notes'], ['publish', 'graph', 'probe-1', 'notes']]);
});

test('a share that is refused, and a publish that is not confirmed or fails, are not a publish', async () => {
  const refused = run({ create: { swmShared: false } });
  await assert.rejects(refused.result, /the share did not finish: .*HTTP 409.*refused/);
  assert.equal(refused.calls.length, 1);
  await assert.rejects(run({ publish: { status: 'tentative' } }).result, /not confirmed: HTTP 200 .*tentative/);
  await assert.rejects(run({ publish: Object.assign(new Error('x'), { httpStatus: 503, responseBody: { error: 'no endpoint' } }) }).result, /HTTP 503 .*no endpoint/);
});

test('what failed attempts left is published in up to three turns each, and what is refused then stays', async () => {
  const refusals = { early: 0, late: 2, never: 9 }, asked = [], lines = [];
  const client = { knowledgeAssetPublish: async (graph, name) => {
    asked.push(`${graph} ${name}`);
    if ((refusals[name] -= 1) >= 0) throw Object.assign(new Error('x'), { httpStatus: 500, responseBody: { error: 'refused' } });
    return confirmed;
  } };
  const stay = await publishLeftovers({ client, names: Object.keys(refusals), contextGraphId: 'graph', receipt: async () => ({ ok: true, to: CONTRACT }),
    sleep: async () => {}, log: line => lines.push(line) });
  assert.deepEqual(stay, ['never']);
  assert.deepEqual(asked, ['graph early', ...Array(3).fill('graph late'), ...Array(3).fill('graph never')]);
  assert.deepEqual(lines.slice(0, 2), ['published early as well', 'published late as well']);
  assert.match(lines[2], /^never stays shared: the publish was not confirmed: HTTP 500 .*refused/);
});

test('the receipt gives the target and the outcome; an unknown transaction gives neither', async (t) => {
  let result = { to: CONTRACT, status: '0x1' };
  const server = createServer((req, res) => { req.resume(); req.on('end', () => res.end(JSON.stringify({ result }))); }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await minedTransaction(url, HASH), { to: CONTRACT, ok: true });
  result = { to: CONTRACT, status: '0x0' };
  assert.deepEqual(await minedTransaction(url, HASH), { to: CONTRACT, ok: false });
  result = null;
  assert.deepEqual(await minedTransaction(url, HASH), { to: null, ok: false });
});
