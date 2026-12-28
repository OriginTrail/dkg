// The endpoints and the chain of scripts/devnet-probe-old-logs-refused.sh, against a chain made up here.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { multicall3Code, registerUntil } from '../devnet-many-graphs.mjs';
import { firstBlock, isNameLookup, startShortLogRpc, TOO_OLD } from '../devnet-short-log-rpc.mjs';

const HEAD = 5000, BLOCKS = 3000, HASH = `0x${'a'.repeat(64)}`;
const hex = (value) => `0x${value.toString(16)}`;
const logs = (id, filter) => ({ jsonrpc: '2.0', id, method: 'eth_getLogs', params: [filter] });

async function setup(t) {
  const asked = [];
  const chain = createServer(async (req, res) => {
    let input = '';
    for await (const chunk of req) input += chunk;
    const body = JSON.parse(input);
    const answer = ({ id, method }) => {
      asked.push(method);
      if (method === 'eth_blockNumber') return { jsonrpc: '2.0', id, result: hex(HEAD) };
      if (method === 'eth_sendRawTransaction' && id === 99) return { jsonrpc: '2.0', id, error: { code: -32000, message: 'nonce too low' } };
      return { jsonrpc: '2.0', id, result: method === 'eth_sendRawTransaction' ? HASH : [] };
    };
    res.end(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)));
  });
  chain.listen(0, '127.0.0.1');
  await once(chain, 'listening');
  const rpc = await startShortLogRpc({ upstream: `http://127.0.0.1:${chain.address().port}`, blocks: BLOCKS, ports: [0, 0, 0], controlPort: 0 });
  t.after(async () => { await rpc.stop(); chain.closeAllConnections(); chain.close(); });
  const ask = async (index, body) => (await fetch(`http://127.0.0.1:${rpc.stats().endpoints[index].port}`, { method: 'POST', body: JSON.stringify(body) })).json();
  const control = async (path) => fetch(`http://127.0.0.1:${rpc.controlPort}/${path}`);
  return { asked, rpc, ask, control };
}

test('logs that begin further back than the limit are refused, and only those', async (t) => {
  const { asked, rpc, ask } = await setup(t);
  const oldest = HEAD - BLOCKS;
  assert.deepEqual(await ask(0, logs(7, { fromBlock: hex(oldest), toBlock: 'latest' })), { jsonrpc: '2.0', id: 7, result: [] });
  assert.equal(asked.filter((method) => method === 'eth_getLogs').length, 1);
  assert.deepEqual(await ask(0, logs(8, { fromBlock: hex(oldest - 1), toBlock: hex(oldest) })), { jsonrpc: '2.0', id: 8, error: TOO_OLD });
  assert.deepEqual(await ask(1, logs(9, { fromBlock: 'earliest' })), { jsonrpc: '2.0', id: 9, error: TOO_OLD });
  assert.equal(asked.filter((method) => method === 'eth_getLogs').length, 1, 'a refused request never reaches the chain');
  const { logsServed, logsRefused, endpoints } = rpc.stats();
  assert.deepEqual([logsServed, logsRefused], [1, 2]);
  assert.deepEqual(endpoints.map(({ oldestRefused }) => oldestRefused), [oldest - 1, 0, null]);
  assert.deepEqual([{}, { fromBlock: 'latest' }, { fromBlock: 'finalized' }, { blockHash: HASH }].map((filter) => firstBlock(filter, HEAD)), [HEAD, HEAD, HEAD, HEAD]);
});

test('in a batch only the calls for old logs are refused', async (t) => {
  const { ask } = await setup(t);
  const answers = await ask(0, [logs(1, { fromBlock: '0x1' }), { jsonrpc: '2.0', id: 2, method: 'eth_blockNumber', params: [] }, logs(3, { fromBlock: hex(HEAD) })]);
  assert.deepEqual(answers.sort((a, b) => a.id - b.id).map(({ error, result }) => error ?? result), [TOO_OLD, hex(HEAD), []]);
  assert.deepEqual(await ask(0, [logs(4, { fromBlock: '0x1' })]), [{ jsonrpc: '2.0', id: 4, error: TOO_OLD }]);
});

test('every attempt to send a transaction counts, and the taken ones are known by their hash', async (t) => {
  const { rpc, ask } = await setup(t);
  const send = (id) => ({ jsonrpc: '2.0', id, method: 'eth_sendRawTransaction', params: ['0x00'] });
  await ask(0, send(1));
  await ask(2, send(99));
  assert.equal(rpc.stats().sends, 2);
  assert.deepEqual(rpc.stats().sent, [HASH]);
});

test('an endpoint that is down refuses connections until it is up again', async (t) => {
  const { rpc, ask, control } = await setup(t);
  const head = { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] };
  const ports = rpc.stats().endpoints.map(({ port }) => port);
  await ask(0, head); // Leaves a connection open.
  const down = await (await control('down?0,1')).json();
  assert.deepEqual(down.endpoints.map(({ up }) => up), [false, false, true]);
  await assert.rejects(ask(0, head));
  await assert.rejects(ask(1, head));
  assert.equal((await ask(2, head)).result, hex(HEAD));
  await control('up?0,1');
  assert.equal((await ask(0, head)).result, hex(HEAD));
  assert.deepEqual(rpc.stats().endpoints.map(({ port }) => port), ports);
  for (const wrong of ['down', 'down?7', 'stop?0']) assert.equal((await control(wrong)).status, 404, wrong);
});

test('a lookup of names is known by the counter and a name in one Multicall3 request', () => {
  const call = (to, data) => ({ method: 'eth_call', params: [{ to, data }, 'latest'] });
  const multicall3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
  assert.equal(isNameLookup(call(multicall3, '0x82ad56cb00ce5a4c70008ce6a5c100')), true);
  assert.equal(isNameLookup(call(multicall3, '0x82ad56cb008ce6a5c100')), false, 'names without the counter: another reader');
  assert.equal(isNameLookup(call(`0x${'1'.repeat(40)}`, '0x82ad56cb00ce5a4c70008ce6a5c100')), false);
  assert.equal(isNameLookup({ method: 'eth_blockNumber', params: [] }), false);
});

test('the refusal is one the node has a unit test for', () => {
  const source = readFileSync(new URL('../../../packages/chain/test/helpers/fake-log-rpc.ts', import.meta.url), 'utf8');
  assert.ok(source.includes(`code: ${TOO_OLD.code},\n    message: '${TOO_OLD.message}`));
});

test('graphs are registered up to the wanted number, and one that does not count ends it', async () => {
  let there = 3;
  assert.equal(await registerUntil({ graphs: 6, count: async () => there, register: async () => { there += 1; } }), 6);
  assert.equal(await registerUntil({ graphs: 2, count: async () => there, register: async () => assert.fail('there are enough') }), 6);
  await assert.rejects(registerUntil({ graphs: 9, count: async () => there, register: async () => {} }), /left the registry at 6 graphs/);
});

test('the code for Multicall3 is all of the fixture', async () => {
  const code = await multicall3Code();
  assert.equal((code.length - 2) / 2, 3808); // As MULTICALL3_RUNTIME_CODE_HASH in packages/chain/src/evm-multicall-wire.ts says.
});
