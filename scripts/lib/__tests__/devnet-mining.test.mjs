// The mining switch of the devnet suites, against a stand-in for the chain that
// notes what it is asked.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { devnetMining } from '../devnet-mining.mjs';

const OFF = ['evm_setIntervalMining 0', 'evm_setAutomine false'];
const ON = ['evm_setAutomine true', 'evm_setIntervalMining 700', 'evm_mine '];

/** `refuseOnce` is a call that the chain answers with an error the first time it is asked. */
async function chain(t, refuseOnce) {
  const asked = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { method, params } = JSON.parse(body);
    const call = `${method} ${params}`;
    asked.push(call);
    const refused = call === refuseOnce;
    if (refused) refuseOnce = undefined;
    response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...(refused ? { error: { code: -32603, message: 'no' } } : { result: true }) }));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { asked, url: `http://127.0.0.1:${server.address().port}`,
    async reaches(count) { for (let i = 0; i < 100 && asked.length < count; i += 1) await sleep(100); } };
}

test('the mining comes back by itself after the limit, and once', async t => {
  const { asked, url, reaches } = await chain(t);
  const mining = devnetMining(url, { limitSeconds: 4, intervalMs: 700 });
  await mining.stop();
  assert.ok(mining.stopped);
  await sleep(1_000);
  assert.deepEqual(asked, OFF);
  await reaches(5);
  await sleep(1_500);
  assert.deepEqual(asked, [...OFF, ...ON]);
  // The script that comes late sets the same once more.
  await mining.start();
  assert.deepEqual(asked, [...OFF, ...ON, ...ON]);
  assert.ok(!mining.stopped);
});

test('after a normal end the helper does nothing any more', async t => {
  const { asked, url } = await chain(t);
  const mining = devnetMining(url, { limitSeconds: 2, intervalMs: 700 });
  await mining.start();
  assert.deepEqual(asked, [], 'nothing was stopped');
  await mining.stop();
  await mining.start();
  assert.ok(!mining.stopped);
  await sleep(4_000);
  assert.deepEqual(asked, [...OFF, ...ON]);
});

test('the mining comes back long before the limit when the script is killed', async t => {
  const { asked, url, reaches } = await chain(t);
  const code = `import { devnetMining } from ${JSON.stringify(new URL('../devnet-mining.mjs', import.meta.url).href)};
    await devnetMining(${JSON.stringify(url)}, { limitSeconds: 60, intervalMs: 700 }).stop();
    setInterval(() => {}, 1000);`;
  const script = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' });
  await reaches(2);
  assert.deepEqual(asked, OFF);
  script.kill('SIGKILL');
  await reaches(5);
  assert.deepEqual(asked, [...OFF, ...ON]);
});

test('the handler of a signal gets the mining back at once', async t => {
  const { asked, url } = await chain(t);
  // In a process of its own, because the call blocks the one that makes it.
  const code = `import { devnetMining } from ${JSON.stringify(new URL('../devnet-mining.mjs', import.meta.url).href)};
    const mining = devnetMining(${JSON.stringify(url)}, { limitSeconds: 60, intervalMs: 700 });
    process.on('SIGTERM', () => { mining.startNow(); process.exit(mining.stopped ? 1 : 0); });
    await mining.stop();
    process.kill(process.pid, 'SIGTERM');
    setInterval(() => {}, 1000);`;
  const [exit] = await once(spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' }), 'exit');
  assert.equal(exit, 0);
  await sleep(2_000);
  assert.deepEqual(asked, [...OFF, ...ON]);
});

test('the helper stays when the chain refuses one call of the handler, and does it later', async t => {
  // The first of the three calls: the last one is accepted, and curl exits with 0 for both.
  const { asked, url, reaches } = await chain(t, ON[0]);
  const code = `import { devnetMining } from ${JSON.stringify(new URL('../devnet-mining.mjs', import.meta.url).href)};
    const mining = devnetMining(${JSON.stringify(url)}, { limitSeconds: 60, intervalMs: 700 });
    await mining.stop();
    mining.startNow();
    process.exit(mining.stopped ? 0 : 1);`;
  const [exit] = await once(spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' }), 'exit');
  assert.equal(exit, 0, 'the mining still counts as stopped');
  await reaches(8);
  assert.deepEqual(asked, [...OFF, ...ON, ...ON]);
});
