import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { devnetChain, leaveOutMulticall3, MULTICALL3, multicall3Code, placeMulticall3 } from '../devnet-multicall3.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DEVNET = join(ROOT, 'scripts/devnet.sh');

/** A chain that knows the two methods the script needs; `code` is what lies at the contract's address. */
function chain({ code = '0x', keeps = true } = {}) {
  const asked = [];
  const rpc = async (method, ...params) => {
    asked.push(method);
    if (method === 'eth_getCode' && params[0] === MULTICALL3) return code;
    if (method === 'hardhat_setCode' && params[0] === MULTICALL3) { if (keeps) [, code] = params; return true; }
    throw new Error(`${method} is not expected`);
  };
  return { rpc, asked, code: () => code };
}

/** The same chain on a port of its own. */
async function listening(t, options) {
  const { rpc, ...rest } = chain(options);
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += part;
    const { method, params } = JSON.parse(body);
    response.end(JSON.stringify(await rpc(method, ...params).then((result) => ({ jsonrpc: '2.0', id: 1, result }), ({ message }) => ({ jsonrpc: '2.0', id: 1, error: { message } }))));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { ...rest, port: String(server.address().port) };
}

/** Runs a piece of shell with the functions of devnet.sh, in a devnet folder of its own. */
async function devnet(t, script, { args = ['start', '2'], env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dkg-multicall3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { DEVNET_MULTICALL3: _, ...inherited } = process.env;
  const child = execFile('bash', ['-c', `exec 2>&1; script=$1; shift; source "$script"; ${script}`, 'bash', DEVNET, ...args], {
    timeout: 60_000, env: { ...inherited, DEVNET_SOURCE_ONLY: '1', DEVNET_DIR: join(dir, 'devnet'), CALLS: join(dir, 'calls'), ...env },
  });
  let output = '';
  child.stdout.on('data', (part) => { output += part; });
  const [status] = await once(child, 'close');
  return { status, output, calls: existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean) : [] };
}

test('the address and the code are the ones that a node looks for', async () => {
  const wire = readFileSync(join(ROOT, 'packages/chain/src/evm-multicall-wire.ts'), 'utf8');
  assert.equal(/MULTICALL3_ADDRESS = '([^']+)'/.exec(wire)[1], MULTICALL3);
  // The unit tests of packages/chain hold the fixture's code against the hash that a node asks for.
  assert.equal(((await multicall3Code()).length - 2) / 2, 3808);
});

test('the contract is placed once, and only where nothing lies yet', async () => {
  const empty = chain();
  assert.equal(await placeMulticall3(empty.rpc), 'placed');
  assert.equal(empty.code(), await multicall3Code());
  assert.equal(await placeMulticall3(empty.rpc), 'is there already');
  assert.equal(empty.asked.filter((method) => method === 'hardhat_setCode').length, 1);

  const other = chain({ code: '0x6001' });
  await assert.rejects(placeMulticall3(other.rpc), /another contract at 0xcA11/);
  assert.equal(other.code(), '0x6001');
  await assert.rejects(placeMulticall3(chain({ keeps: false }).rpc), /did not take the code/);
});

test('an error that the chain answers with is not taken for an empty address', async (t) => {
  const { port } = await listening(t);
  await assert.rejects(devnetChain(port)('eth_getCode', '0x01', 'latest'), /^Error: eth_getCode: eth_getCode is not expected$/);
});

test('a devnet has the contract on its chain by default', async (t) => {
  const { port, code } = await listening(t);
  const { status, output } = await devnet(t, 'place_multicall3', { env: { HARDHAT_PORT: port } });
  assert.equal(status, 0, output);
  assert.match(output, /^\[devnet\] Multicall3 placed \(0xcA11/m);
  assert.equal(code(), await multicall3Code());
});

test('the contract is placed too when the checkout is reached through a link', async (t) => {
  const { port, code } = await listening(t);
  const dir = mkdtempSync(join(tmpdir(), 'dkg-multicall3-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, 'checkout');
  symlinkSync(ROOT, link);
  const child = execFile(process.execPath, [join(link, 'scripts/lib/devnet-multicall3.mjs')], { env: { ...process.env, HARDHAT_PORT: port } });
  assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.equal(code(), await multicall3Code());
});

test('DEVNET_MULTICALL3=0 leaves the chain as it is and says what that means', async (t) => {
  const { port, asked } = await listening(t);
  const { status, output } = await devnet(t, 'place_multicall3', { env: { HARDHAT_PORT: port, DEVNET_MULTICALL3: '0' } });
  assert.equal(status, 0, output);
  assert.match(output, /every chain read goes out by itself/);
  assert.deepEqual(asked, ['eth_getCode']);
});

test('DEVNET_MULTICALL3=0 is refused when the running chain has the contract from an earlier start', async (t) => {
  const { port, code } = await listening(t);
  const start = (env) => devnet(t, 'place_multicall3; echo went on', { env: { HARDHAT_PORT: port, ...env } });
  assert.equal((await start()).status, 0);
  const { status, output } = await start({ DEVNET_MULTICALL3: '0' });
  assert.notEqual(status, 0);
  assert.match(output, /ERROR: Multicall3: the running chain has it already\. Stop the devnet first/);
  assert.doesNotMatch(output, /went on/);
  assert.equal(code(), await multicall3Code());
  await assert.rejects(leaveOutMulticall3(chain({ code: '0x6001' }).rpc), /has it already/);
});

test('a start ends when the contract cannot be placed, and says why', async (t) => {
  const { port } = await listening(t, { code: '0x6001' });
  const taken = await devnet(t, 'place_multicall3; echo went on', { env: { HARDHAT_PORT: port } });
  assert.notEqual(taken.status, 0);
  assert.match(taken.output, /ERROR: Multicall3: the chain has another contract/);
  assert.doesNotMatch(taken.output, /went on/);

  const closed = createServer().listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const { port: nobody } = closed.address();
  closed.close();
  await once(closed, 'close');
  const gone = await devnet(t, 'place_multicall3; echo went on', { env: { HARDHAT_PORT: String(nobody) } });
  assert.notEqual(gone.status, 0);
  assert.match(gone.output, /ERROR: Multicall3: .*ECONNREFUSED/);
  assert.doesNotMatch(gone.output, /went on/);
});

const STEPS = `
for step in ensure_built prepare_layout_versions claim_hardhat_start start_hardhat deploy_contracts place_multicall3 \\
  release_hardhat_start start_blazegraph start_oxigraph_servers stop_devnet_nodes_only; do
  eval "$step() { echo $step >> \\"$CALLS\\"; }"
done
create_node_config() { mkdir -p "$DEVNET_DIR/node$1"; }
start_node() { echo "start_node $1" >> "$CALLS"; }
# The first wait comes after the last node.
sleep() { exit 0; }
cmd_start
`;

test('the contract is on the chain after the deployment and before the first node starts', async (t) => {
  const { status, output, calls } = await devnet(t, STEPS);
  assert.equal(status, 0, output);
  const at = (step) => { assert.ok(calls.includes(step), `${step} in ${calls}`); return calls.indexOf(step); };
  assert.ok(at('deploy_contracts') < at('place_multicall3'));
  assert.ok(at('place_multicall3') < at('start_node 1'));
});

for (const [number, why] of [['11', 'more nodes than accounts'], ['0', 'no node'], ['two', 'not a number'],
  ['010', 'octal for eight'], ['08', 'no octal number'], ['10000000000000000000', 'beyond what bash can count']]) {
  test(`a start with ${number} nodes ends before anything is built (${why})`, async (t) => {
    const { status, output, calls } = await devnet(t, STEPS, { args: ['start', number] });
    assert.notEqual(status, 0);
    assert.match(output, new RegExp(`ERROR: a devnet has 1 to 10 nodes, not ${number}\\.`));
    assert.deepEqual(calls, []);
  });
}

test('ten nodes are possible', async (t) => {
  const { status, output, calls } = await devnet(t, STEPS, { args: ['start', '10'] });
  assert.equal(status, 0, output);
  assert.deepEqual(calls.filter((call) => call.startsWith('start_node')), Array.from({ length: 10 }, (_, i) => `start_node ${i + 1}`));
});

test('start-node names a node that the devnet does not have', async (t) => {
  const missing = await devnet(t, 'start_node() { echo started; }; cmd_start_node "$@"', { args: ['start-node', '11'] });
  assert.notEqual(missing.status, 0);
  assert.match(missing.output, /node11 does not exist at .*start the devnet first/);
  assert.doesNotMatch(missing.output, /started/);
  // The same through the command line, where nothing is stubbed.
  const typed = await devnet(t, 'DEVNET_SOURCE_ONLY=0 bash "$script" "$@"', { args: ['start-node', '11'] });
  assert.equal(typed.status, 1);
  assert.match(typed.output, /node11 does not exist at .*start the devnet first/);

  const there = await devnet(t, 'mkdir -p "$DEVNET_DIR/node3"; start_node() { echo "started $1"; }; cmd_start_node "$@"', { args: ['start-node', '3'] });
  assert.equal(there.status, 0, there.output);
  assert.match(there.output, /started 3/);
});
