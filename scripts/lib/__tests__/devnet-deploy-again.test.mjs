import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const DEVNET = fileURLToPath(new URL('../../devnet.sh', import.meta.url));
const ARTIFACTS = fileURLToPath(new URL('../devnet-hardhat-artifacts.mjs', import.meta.url));

/**
 * Stands in for `hardhat node`: it answers JSON-RPC on --port, records its PID,
 * and ends by itself if a test leaves it behind.
 */
const CHAIN_STUB = `
const { appendFileSync } = require('node:fs');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
require('node:http')
  .createServer((request, response) => response.end('{"jsonrpc":"2.0","id":1,"result":true}'))
  .listen(port, '127.0.0.1', () => appendFileSync(process.env.STUB_CHAINS, process.pid + '\\n'));
setTimeout(() => process.exit(0), 120000);
`;

/** `npx hardhat deploy` fails for the first $STUB_FAILURES calls, then works. */
const NPX_STUB = `#!/bin/bash
[ "$2" = deploy ] || exit 0
echo deploy >> "$STUB_DEPLOYS"
attempt=$(grep -c . "$STUB_DEPLOYS")
if [ "$attempt" -le "$STUB_FAILURES" ]; then
  echo "Error: read ECONNRESET (attempt $attempt)"
  exit 1
fi
printf '{"contracts":{"Hub":{"evmAddress":"0x5FbDB2315678afecb367f032d93F642f64180aa3"}}}' > deployments/localhost_contracts.json
echo 'deploying "Hub" (tx: 0x1)...: deployed at 0x5FbDB2315678afecb367f032d93F642f64180aa3 with 1 gas'
`;

async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

const lines = file => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const alive = pid => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/**
 * A copy of devnet.sh in a repository of its own, so that the real functions
 * remove and write files there only. `npx` and the chain are stubs.
 */
async function devnet(t) {
  const root = mkdtempSync(join(tmpdir(), 'dkg-deploy-again-'));
  const write = (file, content) => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'packages', 'evm-module', 'deployments'), { recursive: true });
  copyFileSync(DEVNET, join(root, 'scripts', 'devnet.sh'));
  mkdirSync(join(root, 'scripts', 'lib'));
  copyFileSync(ARTIFACTS, join(root, 'scripts', 'lib', 'devnet-hardhat-artifacts.mjs'));
  const contract = code => write('packages/evm-module/artifacts-devnet/contracts/Hub.sol/Hub.json',
    JSON.stringify({ abi: [], bytecode: code, deployedBytecode: code }));
  contract('0x01');
  for (const config of ['hardhat.devnet.config.ts', 'hardhat.node.config.ts']) write(`packages/evm-module/${config}`, '');
  write('node_modules/hardhat/internal/cli/bootstrap.js', CHAIN_STUB);
  write('bin/npx', NPX_STUB);
  chmodSync(join(root, 'bin', 'npx'), 0o755);

  const chains = () => lines(join(root, 'chains')).map(Number);
  t.after(() => {
    for (const pid of chains()) if (alive(pid)) process.kill(pid);
    rmSync(root, { recursive: true, force: true });
  });
  const env = {
    ...process.env,
    PATH: `${join(root, 'bin')}:${process.env.PATH}`,
    DEVNET_SOURCE_ONLY: '1',
    DEVNET_DIR: join(root, 'devnet'),
    HARDHAT_PORT: String(await freePort()),
    STUB_CHAINS: join(root, 'chains'),
    STUB_DEPLOYS: join(root, 'deploys'),
  };
  /** The two steps `devnet.sh start` takes before it starts anything else. */
  const run = ({ failures = 0, script = 'claim_hardhat_start; start_hardhat; deploy_contracts; release_hardhat_start', dir = env.DEVNET_DIR } = {}) => {
    const result = spawnSync('bash', ['-c', `exec 2>&1; source "$1"; ${script}`, 'bash', join(root, 'scripts', 'devnet.sh')], {
      encoding: 'utf8',
      timeout: 90_000,
      env: { ...env, DEVNET_DIR: dir, STUB_FAILURES: String(failures) },
    });
    return { status: result.status, output: result.stdout };
  };
  const hardhat = file => join(root, 'devnet', 'hardhat', file);
  return { root, run, contract, chains, hardhat, deploys: () => lines(join(root, 'deploys')).length };
}

test('a start whose first deployment fails deploys once more on a new chain', async t => {
  const { run, chains, hardhat, deploys } = await devnet(t);
  const { status, output } = run({ failures: 1 });
  assert.equal(status, 0, output);
  assert.equal(deploys(), 2);
  assert.equal(chains().length, 2, output);
  assert.deepEqual(chains().map(alive), [false, true]);
  assert.equal(readFileSync(hardhat('../hardhat.pid'), 'utf8').trim(), String(chains()[1]));
  assert.match(readFileSync(hardhat('deploy-1.log'), 'utf8'), /ECONNRESET \(attempt 1\)/);
  assert.match(output, /ECONNRESET \(attempt 1\)[\s\S]*Starting the chain again/);
  assert.match(output, /Contracts deployed\. Hub address: 0x5FbDB2315678afecb367f032d93F642f64180aa3/);
  assert.ok(existsSync(hardhat('deployed')));
});

test('a second failed deployment ends the start and shows the end of its log', async t => {
  const { run, chains, hardhat, deploys } = await devnet(t);
  const { status, output } = run({ failures: 2 });
  assert.equal(status, 1, output);
  assert.equal(deploys(), 2);
  assert.equal(chains().length, 2, output);
  assert.match(output, /Starting the chain again[\s\S]*Last lines of .*deploy\.log:\n.*ECONNRESET \(attempt 2\)/);
  assert.ok(!existsSync(hardhat('deployed')));
});

test('a chain that was left without a finished deployment is replaced', async t => {
  const { run, chains, deploys } = await devnet(t);
  const first = run({ script: 'start_hardhat' });
  assert.equal(first.status, 0, first.output);

  const { status, output } = run();
  assert.equal(status, 0, output);
  assert.match(output, /stale or unverified/);
  assert.equal(deploys(), 1);
  assert.deepEqual(chains().map(alive), [false, true]);
});

test('a second start keeps the chain while the contracts are the same, and replaces it once they changed', async t => {
  const { run, contract, chains, deploys } = await devnet(t);
  assert.equal(run().status, 0);
  const again = run();
  assert.equal(again.status, 0, again.output);
  assert.match(again.output, /already running .*unchanged[\s\S]*already deployed/);
  assert.equal(chains().length, 1);
  assert.equal(deploys(), 1);

  contract('0x02');
  const changed = run();
  assert.equal(changed.status, 0, changed.output);
  assert.equal(deploys(), 2);
  assert.deepEqual(chains().map(alive), [false, true]);
  assert.equal(run().status, 0);
  assert.equal(chains().length, 2);
});

test('a start with another devnet directory leaves the running chain alone', async t => {
  const { root, run, chains, hardhat, deploys } = await devnet(t);
  assert.equal(run().status, 0);
  const other = run({ dir: join(root, 'other-devnet') });
  assert.equal(other.status, 1, other.output);
  assert.match(other.output, /in use by a process that is not the chain of/);
  assert.deepEqual(chains().map(alive), [true]);
  assert.equal(deploys(), 1);
  assert.ok(existsSync(hardhat('deployed')));
});

test('a start does not touch the chain another start is deploying to', async t => {
  const { run, chains, hardhat } = await devnet(t);
  const first = run({ script: 'start_hardhat' });
  assert.equal(first.status, 0, first.output);
  // This test's own process stands for the other start, which is still running.
  writeFileSync(hardhat('starting.pid'), `${process.pid}\n`);
  const { status, output } = run();
  assert.equal(status, 1, output);
  assert.match(output, /another start \(PID \d+\) is deploying/);
  assert.deepEqual(chains().map(alive), [true]);

  // One that ended without cleaning up doesn't keep the next one out.
  writeFileSync(hardhat('starting.pid'), '999999\n');
  const next = run();
  assert.equal(next.status, 0, next.output);
  assert.ok(!existsSync(hardhat('starting.pid')));
});

test('a deployment that works starts one chain and deploys once', async t => {
  const { run, chains, hardhat, deploys } = await devnet(t);
  const { status, output } = run();
  assert.equal(status, 0, output);
  assert.equal(deploys(), 1);
  assert.equal(chains().length, 1, output);
  assert.ok(!existsSync(hardhat('deploy-1.log')));
  assert.doesNotMatch(output, /ERROR|again/);
});
