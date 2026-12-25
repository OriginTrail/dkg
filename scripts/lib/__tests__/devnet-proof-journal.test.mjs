import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { completeProofs, judge } from '../devnet-proof-journal.mjs';

const script = fileURLToPath(new URL('../devnet-proof-journal.mjs', import.meta.url));
const CONTRACT = `0x${'ab'.repeat(20)}`;
const tx = n => `0x${String(n).padStart(64, '0')}`;
const STEPS = ['challenge', 'extracted', 'built', 'submitted'];
const trail = (kaId, period, n, steps = STEPS) => steps.map(status => ({ ts: 't', epoch: '1',
  periodStartBlock: String(period), identityId: '1', status, kaId, cgId: '7', chunkId: '0',
  ...(status === 'submitted' ? { txHash: tx(n) } : {}) }));
const jsonl = rows => rows.map(row => `${JSON.stringify(row)}\n`).join('');

test('a proof needs all its steps in order and a period after the baseline block', () => {
  assert.deepEqual(completeProofs(trail('5', 200, 1), 150).map(p => p.kaId), ['5']);
  assert.deepEqual(completeProofs(trail('5', 100, 1), 150), []);
  assert.deepEqual(completeProofs(trail('5', 150, 1), 150), []);
  for (const missing of STEPS) {
    assert.deepEqual(completeProofs(trail('5', 200, 1, STEPS.filter(step => step !== missing)), 150), [], missing);
  }
  // Steps of another asset or another period do not complete a proof.
  assert.deepEqual(completeProofs([...trail('6', 200, 1, STEPS.slice(0, 3)), ...trail('5', 200, 1, ['submitted'])], 150), []);
  assert.deepEqual(completeProofs([...trail('5', 300, 1, STEPS.slice(0, 3)), ...trail('5', 200, 1, ['submitted'])], 150), []);
});

test('the wanted asset and every core are separate demands', () => {
  const proofs = [{ core: '1', kaId: '5' }, { core: '2', kaId: '6' }];
  assert.equal(judge(proofs, ['1', '2'], '5', true).done, true);
  assert.equal(judge(proofs, ['1', '2'], '9', true).done, false);
  assert.deepEqual(judge(proofs, ['1', '2', '3'], '5', true), { done: false, asset: proofs[0], coresWithout: ['3'] });
  assert.equal(judge(proofs, ['1', '2', '3'], '5', false).done, true);
  assert.equal(judge([], ['1'], 'any', false).done, false);
});

async function devnet(t, receipts, failures = { left: 0 }) {
  const dir = mkdtempSync(join(tmpdir(), 'dkg-proof-journal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const core of [1, 2]) mkdirSync(join(dir, `node${core}`));
  writeFileSync(join(dir, 'contracts.json'), JSON.stringify({ contracts: { RandomSampling: { evmAddress: CONTRACT } } }));
  const server = createServer((req, res) => {
    let input = ''; req.on('data', c => input += c);
    req.on('end', () => {
      const { id, method, params } = JSON.parse(input);
      if (failures.left > 0) {
        failures.left--;
        return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'busy' } }));
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'eth_blockNumber' ? '0x96' : receipts[params[0]] ?? null }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { ...process.env, HARDHAT_PORT: String(server.address().port), CONTRACTS_JSON: join(dir, 'contracts.json') };
  const run = (...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => stdout += c); child.stderr.on('data', c => stderr += c);
    child.on('error', reject); child.on('close', status => resolve({ status, stdout, stderr }));
  });
  const journal = core => join(dir, `node${core}`, 'random-sampling.wal');
  return { dir, env, run, journal };
}

test('only proofs after the baseline that the chain accepted are counted', async t => {
  const accepted = { status: '0x1', to: CONTRACT.toUpperCase().replace('0X', '0x') };
  const net = await devnet(t, { [tx(1)]: accepted, [tx(2)]: { ...accepted, status: '0x0' },
    [tx(3)]: { ...accepted, to: `0x${'cd'.repeat(20)}` }, [tx(4)]: accepted });
  writeFileSync(net.journal(1), jsonl(trail('5', 200, 1)));
  const taken = await net.run('baseline', net.dir, '1', '2');
  assert.equal(taken.status, 0, taken.stderr);
  assert.deepEqual(JSON.parse(taken.stdout), { afterBlock: 150, lines: { 1: 4, 2: 0 } });
  const check = async (ka, cores) => {
    const result = await net.run('check', net.dir, taken.stdout.trim(), ka, cores);
    return { status: result.status, ...JSON.parse(result.stdout) };
  };

  assert.equal((await check('any', 'any-core')).status, 1, 'the proof from before the baseline');
  appendFileSync(net.journal(1), jsonl([...trail('5', 300, 2), ...trail('5', 400, 3), ...trail('5', 500, 9)]));
  assert.equal((await check('5', 'any-core')).status, 1, 'reverted, sent elsewhere, unknown to the chain');
  appendFileSync(net.journal(2), jsonl(trail('5', 600, 4)).trimEnd());
  assert.equal((await check('5', 'any-core')).status, 1, 'the last line is still being written');
  appendFileSync(net.journal(2), '\n');

  const landed = await check('5', 'any-core');
  assert.deepEqual([landed.status, landed.asset.core, landed.asset.txHash, landed.coresWithout], [0, '2', tx(4), ['1']]);
  assert.deepEqual(landed.submitted, { 1: 3, 2: 1 }, 'every submitted row since the baseline, whatever its receipt');
  assert.equal((await check('6', 'any-core')).status, 1, 'another asset');
  assert.equal((await check('5', 'every-core')).status, 1, 'core 1 has no new proof');
});

test('an unreadable baseline or an unreachable chain is not "no proof yet"', async t => {
  const net = await devnet(t, {});
  assert.equal((await net.run('check', net.dir, '{"afterBlock":1', 'any', 'any-core')).status, 2);
  net.env.HARDHAT_PORT = '1';
  assert.equal((await net.run('baseline', net.dir, '1')).status, 2);
  writeFileSync(net.journal(1), jsonl(trail('5', 200, 1)));
  assert.equal((await net.run('check', net.dir, '{"afterBlock":1,"lines":{"1":0}}', 'any', 'any-core')).status, 2);
});

test('two failed chain reads in a row are repeated, the third ends the check and is named', async t => {
  const failures = { left: 0 };
  const net = await devnet(t, { [tx(1)]: { status: '0x1', to: CONTRACT } }, failures);
  writeFileSync(net.journal(1), jsonl(trail('5', 200, 1)));
  const check = () => net.run('check', net.dir, '{"afterBlock":150,"lines":{"1":0}}', '5', 'any-core');
  failures.left = 2;
  const repeated = await check();
  assert.equal(repeated.status, 0, repeated.stderr);
  failures.left = 3;
  const ended = await check();
  assert.deepEqual([ended.status, ended.stdout], [2, '']);
  assert.ok(ended.stderr.includes(`eth_getTransactionReceipt(${tx(1)}) failed 3 times in a row`), ended.stderr);
  assert.ok(ended.stderr.includes('busy'), ended.stderr);
});
