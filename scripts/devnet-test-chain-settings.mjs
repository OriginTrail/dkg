#!/usr/bin/env node
//
// Settings an operator can change that decide how a node pays, sends and waits
// for the chain. On a running six-node devnet two extra Edges start: one with
// all of these settings at once, and a plain one as the control, which gets the
// same wallets and does the same work. Each reaches the chain through a relay in
// this process that notes its transactions, so nothing here depends on what
// others send.
//
//   1. chain.minPublisherNativeWei and chain.minPublisherTracWei: of three
//      wallets one has less gas and one less TRAC than the minimum, and both
//      could still pay. The node with the minimums passes them over, the plain
//      one pays with all three, and after a top-up so does the first.
//   2. chain.approvalPolicy: what each wallet allows the contract to take, and
//      what is left after each publish, for `replenishing`, for the default
//      `per-publish` and, after a restart of the plain node, for `unlimited`.
//   3. chain.finalityConfirmations: a publish is answered when its block has
//      that many confirmations: not with one fewer, and without waiting for one
//      more. For this the blocks are made one by one for some seconds.
//   4. chain.maxFeePerGasWei: no transaction offers more. While the base fee is
//      above it, a publish is refused with nothing sent and a queued one waits,
//      and the plain node publishes; when the fee falls, the queued one goes
//      out by itself, once. The queue has its shipped values, so its first
//      retry is due after about 5 seconds, and each further one after twice
//      the time.
//   5. With all of that set: a new graph, a share, a publish, an update that
//      waits for its confirmations as well, and both versions read on node 6.
//   6. queueRetention: jobs that are too young stay. The node then lives 25
//      hours ahead (only its own clock): in `report` mode finished jobs are
//      counted and stay, in `delete` mode they are gone, and an unfinished one
//      and the published asset stay.
//
// The minimum age for the removal of a job is 24 hours, hence the clock. While
// it is ahead, the node is given nobody to connect to.
//
// Set as well, but not checked by themselves: chain.boundedAuthorityReads,
// chain.indexTickMs and chain.cgRegistryScanPageSize, which only decide what a
// node asks the chain and how often.
//
// The extra nodes are removed at the end, also after a failure and on SIGINT or
// SIGTERM, the base fee is put back, and blocks come by themselves again, which
// they also do when the script is killed; the nodes' logs stay in
// $DEVNET_DIR/probe-logs/chain-settings. One graph stays, which node 6 follows.
//
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE, LIBP2P_PORT_BASE, HARDHAT_PORT,
// DEVNET_OXIGRAPH_BASE, HARDHAT_BLOCK_INTERVAL_MS, and ASSET_WAIT_SEC (180), the longest wait for an asset
// on another node.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { EVERYTHING, holdToPolicy } from './lib/devnet-approval-policy.mjs';
import { bare, checkRun, devnetFromEnv, everyStep, REPO_ROOT, until } from './lib/devnet-check-run.mjs';
import { devnetMining } from './lib/devnet-mining.mjs';
import { minedTransaction, publishOne, shareOne } from './lib/devnet-publish-one.mjs';
import { startShortLogRpc } from './lib/devnet-short-log-rpc.mjs';
import { brief, sleep } from './lib/member-sharing/devnet.mjs';

const { ethers } = createRequire(join(REPO_ROOT, 'packages/evm-module/package.json'))('ethers');
const GRAPH = 'devnet-test', READER = 6, MARK = 'chain-settings-test';
const ASSET_WAIT = Number(process.env.ASSET_WAIT_SEC || 180);
const rpcUrl = `http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`;
const stamp = Date.now().toString(36);

// The settings. What a publish offers on this chain is a tip of 1 gwei and three
// times the base fee, so the cap is below it, and far above the usual base fee.
const FEE_CAP = 600_000_000n, HIGH_BASE_FEE = 2_000_000_000n;
const CONFIRMATIONS = 8;
const MIN_GAS = ethers.parseEther('10'), MIN_TRAC = ethers.parseEther('1000');
const PLENTY_OF_GAS = ethers.parseEther('100'), PLENTY_OF_TRAC = ethers.parseEther('100000');
const REPLENISHING = { mode: 'replenishing', multiple: 3n, refillBelowPercent: 10n };
/** What a job is due after when it has failed: 5 seconds, twice as long each time, at most a minute, and a fifth more or less. */
const RETRY_MS = 5_000, LONGEST_RETRY_MS = 60_000;
/** The longest wait for a complete pass over the finished jobs. One comes a minute (rescanIntervalMs), so a missed one costs no more than that. */
const PASS_WAIT = 180;
const DAY_MS = 86_400_000, AHEAD_MS = DAY_MS + 3_600_000;
const retention = mode => ({
  share: { mode, intervalMs: 1000, succeededMaxAgeMs: DAY_MS, benignFailedMaxAgeMs: DAY_MS, rescanIntervalMs: 60_000 },
  publisher: { mode, intervalMs: 1000, finalizedMaxAgeMs: DAY_MS, rescanIntervalMs: 60_000 },
});
const SETTINGS = {
  maxFeePerGasWei: String(FEE_CAP), finalityConfirmations: CONFIRMATIONS,
  minPublisherNativeWei: String(MIN_GAS), minPublisherTracWei: String(MIN_TRAC),
  approvalPolicy: { mode: 'replenishing', targetAllowanceMultiple: Number(REPLENISHING.multiple), refillBelowFraction: Number(REPLENISHING.refillBelowPercent) / 100 },
  boundedAuthorityReads: true, indexTickMs: 1000, cgRegistryScanPageSize: 500,
};

const devnet = devnetFromEnv();
const { check, finish } = checkRun();
const provider = new ethers.JsonRpcProvider(rpcUrl, { chainId: 31337, name: 'localhost' }, { staticNetwork: true, cacheTimeout: -1 });
if (BigInt(await provider.send('eth_chainId', [])) !== 31337n) throw new Error(`${rpcUrl} is not the local chain of a devnet`);
const abi = name => new ethers.Interface(readFileSync(join(REPO_ROOT, `packages/evm-module/abi/${name}.json`), 'utf8'));
const hub = new ethers.Contract(devnet.nodeConfig(1).chain.hubAddress, abi('Hub'), provider);
const token = new ethers.Contract(await hub.getContractAddress('Token'), abi('Token'), provider);
const lifecycle = new ethers.Contract(await hub.getContractAddress('KnowledgeAssetsLifecycle'), abi('KnowledgeAssetsLifecycle'), provider);
const assetsOnChain = new ethers.Contract(await hub.getAssetStorageAddress('DKGKnowledgeAssets'), abi('DKGKnowledgeAssets'), provider);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const gwei = amount => `${ethers.formatUnits(amount, 'gwei')} gwei`;

// ───────────────────────── the base fee ─────────────────────────

const baseFee = async () => (await provider.getBlock('latest')).baseFeePerGas;
const usualBaseFee = await baseFee();
if (usualBaseFee >= FEE_CAP) throw new Error(`the base fee is ${gwei(usualBaseFee)} already, so nothing can be sent with a cap of ${gwei(FEE_CAP)}`);
const nextBaseFee = fee => provider.send('hardhat_setNextBlockBaseFeePerGas', [ethers.toQuantity(fee)]);
/** Set while the base fee is held up; resolves once nothing raises it any more. */
let holding = null;

/** Holds the base fee up. The chain takes a value for one block only and lowers it by itself after that. */
async function raiseBaseFee() {
  const held = { on: true };
  held.done = (async () => {
    while (held.on) { await nextBaseFee(HIGH_BASE_FEE); await sleep(200); }
  })();
  held.done.catch(() => {}); // Awaited in lowerBaseFee, which throws it.
  holding = held;
  await until(async () => { const fee = await baseFee(); return { ok: fee > FEE_CAP, why: `the base fee is ${gwei(fee)}` }; }, 20, 250);
}
async function lowerBaseFee() {
  const held = holding;
  if (held) { held.on = false; holding = null; }
  try { await held?.done; } finally { await nextBaseFee(usualBaseFee); }
  await until(async () => { const fee = await baseFee(); return { ok: fee <= FEE_CAP, why: `the base fee is ${gwei(fee)}` }; }, 60, 250);
}

// ───────────────────────── making blocks ─────────────────────────

/** Every pause here is over after less than a minute; the limit is for a run that is cut off. */
const mining = devnetMining(rpcUrl, { limitSeconds: 90 });

// ───────────────────────── the extra nodes ─────────────────────────

/** The extra nodes of this run: { num, label, relay, overrides, publishes }. */
const extra = [];
/** Ends a running devnet.sh when a signal stops this script. */
const halt = new AbortController();
async function devnetSh(args, env = {}) {
  const { status, output } = await devnet.devnetSh(args.map(String), env, 300_000, { signal: halt.signal });
  if (status !== 0) throw new Error(`devnet.sh ${args.join(' ')}: ${output.slice(-300)}`);
}
const storePort = num => Number(process.env.DEVNET_OXIGRAPH_BASE || 7900) + num;
const portsOf = num => [...devnet.nodePorts(num), storePort(num)];
const walletsOf = num => JSON.parse(readFileSync(join(devnet.nodeDir(num), 'wallets.json'), 'utf8')).wallets.map(({ address }) => address);
const requests = node => node.relay.stats().endpoints[0].requests;

function freeNumber() {
  const num = [7, 8, 9, 10].find(n => !existsSync(devnet.nodeDir(n)) && !portsOf(n).some(port => devnet.listening(port)));
  if (!num) throw new Error('no free number for an extra node: a folder or a port of each of 7 to 10 is taken');
  return num;
}

async function addNode(label, chain, more = {}) {
  const num = freeNumber();
  // Every log is within reach here: this relay refuses nothing and only notes what it passes on.
  const relay = await startShortLogRpc({ upstream: rpcUrl, blocks: Number.MAX_SAFE_INTEGER, ports: [0], controlPort: 0 });
  const like = { ...devnet.nodeConfig(5).chain, rpcUrl: `http://127.0.0.1:${relay.stats().endpoints[0].port}`, rpcUrls: undefined };
  const node = { num, label, relay, publishes: [], overrides: {
    chain: { ...like, ...chain },
    store: { backend: 'oxigraph-server', options: { port: storePort(num) } },
    ...more,
  } };
  extra.push(node);
  await devnetSh(['addnode', num, 'edge'], {
    DEVNET_ENABLE_PUBLISHER: '1', DEVNET_ADDNODE_MARK_NAME: MARK, DEVNET_ADDNODE_MARK_TEXT: stamp,
    DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify(node.overrides),
  });
  await ready(node);
  if (requests(node) === 0) throw new Error(`node ${num} does not reach the chain through its relay`);
  return node;
}

/** It answers, its queue runs, and it sees the three Cores that a publish needs. */
const ready = ({ num }) => until(async () => {
  const answer = await devnet.api(num, 'GET', '/api/status');
  const { asyncPublisher, connectedPeers } = answer.json ?? {};
  return { ok: answer.status === 200 && asyncPublisher?.available === true && connectedPeers >= 3,
    why: answer.status === 200 ? `node ${num}: queue ${JSON.stringify(asyncPublisher)}, ${connectedPeers} peers` : `node ${num}: ${brief(answer)}` };
}, 180, 1000);

/** Starts a node anew with other settings. The new values have to name every key again that is to change: a missing one stays. */
async function restart(node, overrides, env) {
  node.overrides = { ...node.overrides, ...overrides };
  writeFileSync(join(devnet.nodeDir(node.num), 'addnode-overrides.json'), JSON.stringify(node.overrides));
  await devnetSh(['restart-node', node.num], env);
}

/** Whether the folder of this number is one that this run made. */
function isOurs(num) {
  const mark = join(devnet.nodeDir(num), MARK);
  return existsSync(mark) && readFileSync(mark, 'utf8').trim() === stamp;
}
/** Stops an extra node and removes its folder. Synchronous, for the handler of a signal. */
function removeNode({ num }) {
  if (!isOurs(num)) return;
  const home = devnet.nodeDir(num);
  const { status, output } = devnet.devnetShSync(['stop-node', String(num)]);
  const kept = join(devnet.dir, 'probe-logs/chain-settings');
  mkdirSync(kept, { recursive: true });
  if (existsSync(devnet.logFile(num))) copyFileSync(devnet.logFile(num), join(kept, `node${num}-${stamp}.log`));
  const open = portsOf(num).filter(port => devnet.listening(port));
  if (status !== 0 || open.length > 0) throw new Error(`node ${num} did not stop (exit ${status}, open ports [${open}]): ${output.slice(-300)}`);
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

const cleanUp = () => everyStep([
  mining.start,
  lowerBaseFee,
  // First without blocking, so that the relays answer a node that is stopping.
  ...extra.map(({ num }) => async () => { if (isOurs(num)) await devnetSh(['stop-node', num]); }),
  ...extra.map(node => () => removeNode(node)),
  ...extra.map(({ relay }) => () => relay.stop()),
]);

// `on` and not `once`: a second signal must not end the script while it cleans up.
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    console.log(`stopped by ${signal}`);
    halt.abort();
    // Synchronous, so that nothing goes on meanwhile. Nothing holds the base fee up any more after this.
    if (holding) holding.on = false;
    spawnSync('curl', ['-s', '-m', '10', '-H', 'content-type: application/json', '-d',
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'hardhat_setNextBlockBaseFeePerGas', params: [ethers.toQuantity(usualBaseFee)] }), rpcUrl]);
    mining.startNow();
    for (const node of extra) {
      try { removeNode(node); console.log(`  node ${node.num} is removed`); } catch (error) { console.log(`  not done: ${error.message}`); }
    }
    process.exit(code);
  });
}

// ───────────────────────── wallets, assets and transactions ─────────────────────────

const setGas = (address, amount) => provider.send('hardhat_setBalance', [address, ethers.toQuantity(amount)]);
/** Sets the TRAC of a wallet in the token's own storage, where its balances are at slot 1. */
async function setTrac(address, amount) {
  const slot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [address, 1n]));
  await provider.send('hardhat_setStorageAt', [token.target, slot, ethers.toBeHex(amount, 32)]);
  if (await token.balanceOf(address) !== amount) throw new Error(`the TRAC of ${address} could not be set`);
}

/** How many transactions a node has sent so far. */
const sentBy = node => node.relay.stats().sent.length;
/** The transactions of a node since then, in their order. */
async function transactionsOf(node, since) {
  const found = await Promise.all([...new Set(node.relay.stats().sent.slice(since))].map(async hash => ({ tx: await provider.getTransaction(hash), receipt: await provider.getTransactionReceipt(hash) })));
  const lost = found.filter(({ tx, receipt }) => !tx || !receipt).length;
  if (lost > 0) throw new Error(`the chain does not know ${lost} transaction(s) of node ${node.num}`);
  return found;
}
/** The most a transaction offers for its gas. */
const offered = ({ tx }) => tx.maxFeePerGas ?? tx.gasPrice;
const toLifecycle = ({ tx }) => same(tx.to, lifecycle.target);

const PREDICATE = 'http://schema.org/name';
const content = (name, value) => [{ subject: `urn:settings:${name}`, predicate: PREDICATE, object: JSON.stringify(value), graph: '' }];
let named = 0;
/** All names have one length, so all assets cost the same. */
const nextName = () => `asset-${String(++named).padStart(3, '0')}-${stamp}`;

/** One new asset published through a node, with what it cost, who paid, and how deep its block was when the answer came. */
async function publish(node, contextGraphId = GRAPH) {
  const name = nextName(), since = sentBy(node);
  let head;
  const { txHash, kaId } = await publishOne({ client: await devnet.client(node.num), name, contextGraphId, quads: content(name, 'first'),
    receipt: async hash => { head = await provider.getBlockNumber(); return minedTransaction(rpcUrl, hash); } });
  const transactions = await transactionsOf(node, since);
  const mine = transactions.filter(toLifecycle);
  if (mine.length !== 1 || mine[0].tx.hash !== txHash) throw new Error(`node ${node.num} sent ${mine.length} transactions to the contract for one publish`);
  const [{ tx, receipt }] = mine;
  const approvals = transactions.filter(({ tx: { from, to } }) => same(to, token.target) && same(from, tx.from)).map(({ tx: { data } }) => {
    const call = token.interface.parseTransaction({ data });
    if (call?.name !== 'approve' || !same(call.args[0], lifecycle.target)) throw new Error(`node ${node.num} called ${call?.name} of the token`);
    return call.args[1];
  });
  return { name, contextGraphId, kaId: String(kaId), wallet: tx.from.toLowerCase(), cost: lifecycle.interface.parseTransaction(tx).args[0].tokenAmount,
    approvals, left: await token.allowance(tx.from, lifecycle.target), depth: head - receipt.blockNumber, transactions };
}
/**
 * Has a node send one transaction to the contract and answer, and throws unless
 * the answer comes exactly with the confirmations of the setting: with one block
 * too few it has to stay out, and with that block it has to come. Blocks are
 * made by hand meanwhile, so neither the speed of the node nor of this script
 * changes the result. Gives what `send` gives, or `late` when the blocks were
 * already too many as the mining stopped, which shows nothing about the node.
 */
async function oneAnswer(node, send) {
  const since = sentBy(node);
  let answer, late;
  const answered = send().then(value => { answer = { value }; }, error => { answer = { error }; });
  const early = () => (answer.error ? `it ended with: ${answer.error.message}` : 'the answer was there');
  try {
    const { receipt } = await until(async () => {
      const ended = answer !== undefined;
      const sent = await Promise.all(node.relay.stats().sent.slice(since).map(hash => provider.getTransactionReceipt(hash)));
      const mined = sent.find(found => found && same(found.to, lifecycle.target));
      if (ended && !mined) throw new Error(`without a transaction to the contract in a block, ${early()}`);
      return { ok: mined !== undefined, receipt: mined, why: `node ${node.num} has no transaction to the contract in a block` };
    }, 180, 100);
    const seen = Date.now();
    await mining.stop();
    // The block of the transaction is the first confirmation.
    const enough = receipt.blockNumber + CONFIRMATIONS - 1;
    let head = await provider.getBlockNumber();
    if (head >= enough) {
      late = `this script stopped the mining too slowly: ${head - receipt.blockNumber} blocks were on top of the transaction by then, and at most ${CONFIRMATIONS - 2} may be (${Date.now() - seen} ms went by after the transaction was seen in its block)`;
    } else {
      for (; head < enough - 1; head = await provider.getBlockNumber()) await provider.send('evm_mine', []);
      await sleep(8_000); // The node looks every 2 seconds.
      if (answer) throw new Error(`with ${CONFIRMATIONS - 1} confirmations, ${early()}`);
      if (await provider.getBlockNumber() !== enough - 1) throw new Error('NOT RUN: blocks were still made although the mining was stopped');
      await provider.send('evm_mine', []);
      await until(() => ({ ok: answer !== undefined, why: `no answer with ${CONFIRMATIONS} confirmations` }), 30, 250);
    }
  } finally {
    await mining.start();
    await answered;
  }
  if (answer.error) throw answer.error;
  return { value: answer.value, late };
}
/** The same, with one more attempt when the first came too late. `send` has to send something new each time. */
async function answeredExactly(node, send) {
  const first = await oneAnswer(node, send);
  if (!first.late) return first.value;
  console.log(`  once more, because ${first.late}`);
  const second = await oneAnswer(node, send);
  if (second.late) throw new Error(`NOT RUN: twice ${second.late}`);
  return second.value;
}
const publishNoted = async node => { const done = await publish(node); node.publishes.push(done); return done; };

async function allowancesOf(node) {
  return Object.fromEntries(await Promise.all(walletsOf(node.num).map(async address => [address.toLowerCase(), await token.allowance(address, lifecycle.target)])));
}
/** One publish that nothing is measured on: a Core that has just started may still decline, and then it is tried again with a new asset. */
const firstPublish = node => until(async () => {
  try { await publish(node); return { ok: true }; } catch (error) { return { ok: false, why: error.message }; }
}, ASSET_WAIT, 5000);
/** Publishes until every wallet of the node has paid once: they take turns, so nine publishes are plenty for three. */
async function untilAllPay(node) {
  const waiting = new Set(walletsOf(node.num).map(address => address.toLowerCase()));
  let publishes = 0;
  while (waiting.size > 0 && publishes < 9) { waiting.delete((await publishNoted(node)).wallet); publishes += 1; }
  if (waiting.size > 0) throw new Error(`in ${publishes} publishes ${waiting.size} of the wallets of node ${node.num} never paid`);
  return `${publishes} publishes`;
}

/** Waits until a view of a node shows exactly this value of an asset. */
const holds = (num, { name, contextGraphId }, value, view = 'verifiable-memory') => until(async () => {
  const { rows, error } = await devnet.rows(num, { contextGraphId, view, sparql: `SELECT DISTINCT ?v WHERE { <urn:settings:${name}> <${PREDICATE}> ?v }` });
  const values = rows?.map(row => bare(row.v).replace(/^"|"$/g, ''));
  return { ok: values?.length === 1 && values[0] === value, why: error ?? `node ${num} shows [${values}]` };
}, ASSET_WAIT);

// ───────────────────────── the parts ─────────────────────────

/** A check without which the rest of its part makes no sense: when it fails, the part ends. */
async function needed(name, work) {
  if (!await check(name, work)) throw new Error(`it ended at the failed check "${name}"`);
}

/** Parts 1 to 3: both nodes publish with the same three wallets, and what they did is held against the settings. */
async function wallets(set, plain) {
  for (const node of [set, plain]) {
    const [rich, littleGas, littleTrac] = walletsOf(node.num);
    for (const address of [rich, littleTrac]) await setGas(address, PLENTY_OF_GAS);
    for (const address of [rich, littleGas]) await setTrac(address, PLENTY_OF_TRAC);
    await setGas(littleGas, MIN_GAS / 2n);
    await setTrac(littleTrac, MIN_TRAC / 10n);
  }
  // A node remembers the balances of its wallets for 15 seconds.
  await Promise.all([needed('each extra node has published once', () => Promise.all([set, plain].map(firstPublish)).then(() => {})), sleep(16_000)]);
  for (const node of [set, plain]) node.allowed = await allowancesOf(node);

  await Promise.all([
    check('with the minimums set, only the wallet above both of them pays', async () => {
      const rich = walletsOf(set.num)[0];
      for (let i = 0; i < 4; i += 1) {
        const { wallet } = await publishNoted(set);
        if (!same(wallet, rich)) throw new Error(`publish ${i + 1} was paid by a wallet below a minimum`);
      }
      return '4 publishes';
    }),
    check('without them, the wallets with little gas and little TRAC pay too', () => untilAllPay(plain)),
  ]);
  await check('after a top-up the two wallets pay again', async () => {
    const [, littleGas, littleTrac] = walletsOf(set.num);
    await setGas(littleGas, PLENTY_OF_GAS);
    await setTrac(littleTrac, PLENTY_OF_TRAC);
    return untilAllPay(set);
  });

  await check('replenishing: a wallet allows three times the cost, and again when that is used up', () => {
    const { approved, without } = holdToPolicy(REPLENISHING, set.publishes, set.allowed);
    if (approved === 0 || without === 0) throw new Error(`${approved} publishes with an approval and ${without} without show nothing`);
    return `${approved} approvals in ${approved + without} publishes`;
  });
  await check('per-publish, the default: a wallet allows exactly the cost, each time', () => {
    const { approved, without } = holdToPolicy({ mode: 'per-publish' }, plain.publishes, plain.allowed);
    if (without > 0) throw new Error(`${without} publishes had no approval`);
    return `${approved} approvals`;
  });

  await check(`a publish is answered with exactly ${CONFIRMATIONS} confirmations of its block, and without the setting earlier`, async () => {
    const usual = plain.publishes.map(({ depth }) => depth);
    if (usual.length === 0) throw new Error('the plain node published nothing');
    // The block itself is the first confirmation.
    if (Math.min(...usual) >= CONFIRMATIONS - 1) throw new Error(`the plain node was as late, so this shows nothing: ${usual}`);
    await answeredExactly(set, () => publish(set));
    return `the plain node with ${Math.min(...usual) + 1}`;
  });
  await check(`no transaction offers more than the cap of ${gwei(FEE_CAP)}, and without it each publish does`, () => {
    const [capped, usual] = [set, plain].map(({ publishes }) => publishes.flatMap(({ transactions }) => transactions));
    if (capped.length === 0 || usual.length === 0) throw new Error('one of the nodes sent nothing');
    const over = capped.filter(transaction => offered(transaction) > FEE_CAP);
    if (over.length > 0) throw new Error(`${over.length} of ${capped.length} offer more, up to ${gwei(over.map(offered).reduce((a, b) => (a > b ? a : b)))}`);
    const under = usual.filter(toLifecycle).filter(transaction => offered(transaction) <= FEE_CAP);
    if (under.length > 0) throw new Error(`${under.length} publishes of the plain node offer no more either, so this shows nothing`);
    return `${capped.length} transactions, ${usual.length} of the plain node`;
  });
}

// ── the queue ──

const job = async (node, id) => {
  const answer = await devnet.api(node.num, 'GET', `/api/publisher/job?id=${encodeURIComponent(id)}`);
  const found = answer.json?.job;
  return { status: answer.status, job: found, why: found ? `job ${found.status}, ${found.failure?.code ?? 'no failure'}, ${found.retries?.retryCount} retries` : brief(answer) };
};
const shareJob = async (node, id) => {
  const answer = await devnet.api(node.num, 'GET', `/api/knowledge-assets/swm/share-jobs/${encodeURIComponent(id)}`);
  return { status: answer.status, job: answer.json, why: brief(answer) };
};

async function shareNew(node) {
  const name = nextName();
  await shareOne({ client: await devnet.client(node.num), name, contextGraphId: GRAPH, quads: content(name, 'first') });
  return { name, contextGraphId: GRAPH };
}
async function enqueue(node, asset) {
  const answer = await devnet.settled(node.num, 'POST', `/api/knowledge-assets/${asset.name}/vm/publish-async`, { contextGraphId: GRAPH });
  if (answer.status !== 202 || !answer.json?.jobId) throw new Error(`the publish was not queued: ${brief(answer)}`);
  return answer.json.jobId;
}
/** Waits until a queued publish has failed because of the fee and is to be tried again, and gives that state of the job. */
const waitsForFee = async (node, id) => (await until(async () => {
  const seen = await job(node, id);
  return { ...seen, ok: seen.job?.status === 'failed' && seen.job.failure?.code === 'fee_cap_below_base_fee' && Number.isFinite(seen.job.timestamps?.nextRetryAt) };
}, 90, 250)).job;

/** Part 4. Gives the finished job, for the removal later on. */
async function feeAboveCap(set, plain) {
  const direct = await shareNew(set), queued = await shareNew(set);
  const attempts = () => set.relay.stats().sends;
  let id, since, sends;
  try {
    await needed(`the base fee goes up to ${gwei(HIGH_BASE_FEE)}`, raiseBaseFee);
    await check('a publish is refused, says why, and sends nothing', async () => {
      const before = attempts();
      const answer = await devnet.api(set.num, 'POST', `/api/knowledge-assets/${direct.name}/vm/publish`, { contextGraphId: GRAPH }, { timeoutMs: 180_000 });
      if (answer.status < 400 || !/maxFeePerGasWei/.test(answer.text)) throw new Error(`the answer was ${brief(answer)}`);
      if (attempts() !== before) throw new Error(`the node sent ${attempts() - before} transaction(s)`);
      return `HTTP ${answer.status}`;
    });
    await needed('a queued publish waits, sends nothing, and is due again after the time of its retry', async () => {
      sends = attempts();
      since = sentBy(set);
      id = await enqueue(set, queued);
      const { timestamps, retries } = await waitsForFee(set, id);
      if (attempts() !== sends) throw new Error(`the node sent ${attempts() - sends} transaction(s)`);
      const wait = timestamps.nextRetryAt - timestamps.failedAt, due = Math.min(LONGEST_RETRY_MS, RETRY_MS * 2 ** retries.retryCount);
      // The two times are taken one after the other, hence the 100 ms.
      if (!(wait >= due * 0.8 - 100 && wait <= Math.min(LONGEST_RETRY_MS, due * 1.2) + 100)) {
        throw new Error(`after ${retries.retryCount} retries it is due again after ${wait} ms, not after ${due} with a fifth more or less`);
      }
      return `${wait} ms, after ${retries.retryCount} retries`;
    });
    await check('the plain node publishes at that fee', async () => {
      const { transactions } = await publish(plain);
      const { receipt } = transactions.find(toLifecycle);
      const { baseFeePerGas } = await provider.getBlock(receipt.blockNumber);
      if (baseFeePerGas <= FEE_CAP) throw new Error(`its block had a base fee of ${gwei(baseFeePerGas)}, so this shows nothing`);
      return `base fee ${gwei(baseFeePerGas)}`;
    });
    await check('the queued publish still waits', async () => {
      if (attempts() !== sends) throw new Error(`the node sent ${attempts() - sends} transaction(s)`);
      const { status, job: now, why } = await job(set, id);
      if (status !== 200 || now.status === 'finalized') throw new Error(why);
    });
  } finally {
    await lowerBaseFee();
  }
  await needed('when the fee falls, it goes out by itself, once, and within the cap', async () => {
    await until(async () => { const seen = await job(set, id); return { ...seen, ok: seen.job?.status === 'finalized' }; }, 180, 1000);
    const mine = (await transactionsOf(set, since)).filter(toLifecycle);
    if (mine.length !== 1 || mine[0].receipt.status !== 1) throw new Error(`the node sent ${mine.length} transactions to the contract`);
    if (offered(mine[0]) > FEE_CAP) throw new Error(`it offered ${gwei(offered(mine[0]))}`);
    await holds(set.num, queued, 'first');
  });
  return { id, asset: queued };
}

/** Part 5. */
async function allAtOnce(set) {
  const id = `chain-settings-${stamp}`;
  await needed('a new graph is created and registered', async () => {
    const made = await devnet.settled(set.num, 'POST', '/api/context-graph/create', { id, name: id, accessPolicy: 0, publishPolicy: 1, register: true });
    if (made.status !== 200 || !made.json?.onChainId) throw new Error(brief(made));
  });
  let asset;
  await needed(`an asset is shared, published there and read on node ${READER}`, async () => {
    const followed = await devnet.settled(READER, 'POST', '/api/context-graph/subscribe', { contextGraphId: id });
    if (followed.status !== 200) throw new Error(`node ${READER} does not follow the graph: ${brief(followed)}`);
    let attempts = 0;
    // As a client would: the node takes some blocks to see its own new graph. Every attempt is a new asset.
    ({ asset } = await until(async () => {
      attempts += 1;
      try { return { ok: true, asset: await publish(set, id) }; } catch (error) { return { ok: false, why: `attempt ${attempts}: ${error.message}` }; }
    }, ASSET_WAIT, 5000));
    await holds(READER, asset, 'first');
    return `attempt ${attempts}`;
  });
  await check(`its update is answered with exactly ${CONFIRMATIONS} confirmations, stays within the cap, and is read on node ${READER}`, async () => {
    const since = sentBy(set), values = ['second', 'third'];
    let value;
    const answer = await answeredExactly(set, async () => {
      value = values.shift();
      const quads = content(asset.name, value), precomputedUpdateAttestation = await sealOf(asset, quads);
      const updated = await devnet.api(set.num, 'POST', '/api/update',
        { kaId: asset.kaId, contextGraphId: id, quads, precomputedUpdateAttestation }, { timeoutMs: 180_000 });
      if (updated.status !== 200 || updated.json?.status !== 'confirmed') throw new Error(brief(updated));
      return updated;
    });
    const transactions = await transactionsOf(set, since), { receipt } = transactions.find(({ tx }) => tx.hash === answer.json.txHash) ?? {};
    if (receipt?.status !== 1) throw new Error(`the chain has no successful transaction ${answer.json.txHash} of this node`);
    if (transactions.some(transaction => offered(transaction) > FEE_CAP)) throw new Error('it offered more than the cap');
    await holds(READER, asset, value);
  });
}

/** The owner's signature under an update, made with the devnet's own throwaway wallet. */
async function sealOf({ kaId }, quads) {
  const owner = await assetsOnChain.ownerOf(kaId);
  const wallet = devnet.nodeNumbers().flatMap(num => JSON.parse(readFileSync(join(devnet.nodeDir(num), 'wallets.json'), 'utf8')).wallets).find(({ address }) => same(address, owner));
  if (!wallet) throw new Error(`the owner ${owner} of asset ${kaId} is no wallet of this devnet`);
  const sealed = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/devnet-update-seal.mjs'), '--key', wallet.privateKey, '--ka-id', kaId, '--quads-json', JSON.stringify(quads)],
    { encoding: 'utf8', env: { ...process.env, RPC_URL: rpcUrl } });
  const { ok, error, precomputedUpdateAttestation } = JSON.parse(sealed.stdout || '{"error":"no answer"}');
  if (!ok) throw new Error(`the update could not be signed: ${error}`);
  return precomputedUpdateAttestation;
}

/** Part 2 once more: the plain node with the shorthand of the third policy. */
async function unlimited(plain) {
  await check('unlimited: a wallet allows everything once, and never again', async () => {
    await restart(plain, { chain: { ...plain.overrides.chain, approvalPolicy: 'unlimited' } });
    await ready(plain);
    const before = await allowancesOf(plain), publishes = [], paid = new Set();
    // Of four publishes at least two have the same wallet, as there are three.
    for (let again = false; !again;) {
      const done = await publish(plain);
      publishes.push(done);
      again = paid.has(done.wallet);
      paid.add(done.wallet);
    }
    const { approved, without } = holdToPolicy({ mode: 'unlimited' }, publishes, before);
    if (approved === 0 || without === 0) throw new Error(`${approved} publishes with an approval and ${without} without show nothing`);
    if (publishes.at(-1).left !== EVERYTHING) throw new Error('the allowance was used up in part');
    return `${approved} approvals in ${publishes.length} publishes`;
  });
}

// ── the removal of finished jobs ──

/** An asset shared through the queue; its finished job. */
async function finishedShareJob(node) {
  const name = nextName();
  const made = await devnet.settled(node.num, 'POST', '/api/knowledge-assets', { contextGraphId: GRAPH, name, quads: content(name, 'first') });
  if (made.status !== 201) throw new Error(`the draft was not made: ${brief(made)}`);
  const queued = await devnet.settled(node.num, 'POST', `/api/knowledge-assets/${name}/swm/share-async`, { contextGraphId: GRAPH });
  if (queued.status !== 200 || !queued.json?.jobId) throw new Error(`the share was not queued: ${brief(queued)}`);
  await until(async () => { const seen = await shareJob(node, queued.json.jobId); return { ...seen, ok: seen.job?.state === 'succeeded' }; }, 120, 1000);
  return queued.json.jobId;
}

/** Waits for a complete pass of both removals in this mode since `offset` in the log, and gives what each counted. */
async function passes(node, mode, offset) {
  const { counted } = await until(() => {
    const text = devnet.logSince(node.num, offset);
    const found = ['async_lift_retention_pass', 'async_promote_retention_pass'].map(line =>
      [...text.matchAll(new RegExp(`${line} mode=${mode} scanned=(\\d+) wouldDelete=(\\{[^}]*\\}) deleted=(\\{[^}]*\\})`, 'g'))]
        .map(([, , would, deleted]) => ({ would: JSON.parse(would), deleted: JSON.parse(deleted) }))[0]);
    return { ok: found.every(Boolean), counted: found, why: `complete passes in ${mode} mode in the log: publish queue ${found[0] ? 'yes' : 'no'}, share queue ${found[1] ? 'yes' : 'no'}` };
  }, PASS_WAIT, 1000);
  return counted;
}

/** Part 6. */
async function removal(set, published) {
  const sharedId = await finishedShareJob(set);
  /** The jobs, by name. One that is there answers with HTTP 200, one that is gone with 404. */
  const jobs = { published: () => job(set, published.id), shared: () => shareJob(set, sharedId) };
  const answers = (names, status) => Promise.all(names.map(name => until(async () => {
    const seen = await jobs[name]();
    return { ok: seen.status === status, why: `the ${name} job: ${seen.why}` };
  }, 60, 1000)));

  await check('finished jobs that are too young stay in delete mode', async () => {
    // A pass over all jobs comes once a minute, so the next one has seen them.
    await passes(set, 'delete', devnet.logSize(set.num));
    await answers(['published', 'shared'], 200);
  });

  // An unfinished job: the fee keeps it back now, and a cap below any base fee after the restarts.
  let waiting;
  const asset = await shareNew(set);
  try {
    await raiseBaseFee();
    waiting = await enqueue(set, asset);
    await waitsForFee(set, waiting);
    await devnetSh(['stop-node', set.num]);
  } finally {
    await lowerBaseFee();
  }
  jobs.unfinished = () => job(set, waiting);

  const clock = {
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${new URL('./lib/devnet-shifted-clock.mjs', import.meta.url).href}`.trim(),
    DEVNET_CLOCK_SHIFT_MS: String(AHEAD_MS),
  };
  const [first] = (devnet.nodeConfig(set.num).authorityIndex?.trustedCorePeers ?? []);
  const alone = {
    chain: { ...set.overrides.chain, maxFeePerGasWei: '1' }, relay: 'none', bootstrapPeers: [],
    // An Edge has to name a Core here. This one is at an address where nobody listens.
    ...(first ? { authorityIndex: { mode: 'core-snapshot', trustedCorePeers: [`/ip4/127.0.0.1/tcp/1/p2p/${first.split('/p2p/').at(-1)}`] } } : {}),
  };
  /** Starts the node 25 hours ahead with this mode; gives the size of its log before that. */
  const ahead = async mode => {
    const offset = devnet.logSize(set.num);
    await restart(set, { ...alone, queueRetention: retention(mode) }, clock);
    await until(async () => { const answer = await devnet.api(set.num, 'GET', '/api/status'); return { ok: answer.status === 200, why: brief(answer) }; }, 120, 1000);
    return offset;
  };

  await needed('25 hours later, report mode counts the finished jobs and removes none', async () => {
    const offset = await ahead('report');
    const [publishes, shares] = await passes(set, 'report', offset);
    if (!(publishes.would.finalized >= 1) || !(shares.would.succeeded >= 1)) throw new Error(`it would remove ${JSON.stringify([publishes.would, shares.would])}`);
    await answers(['published', 'shared', 'unfinished'], 200);
    return `${publishes.would.finalized} publish and ${shares.would.succeeded} share job(s)`;
  });
  await check('delete mode removes them, and leaves the unfinished job and the published asset', async () => {
    const offset = await ahead('delete');
    const [publishes, shares] = await passes(set, 'delete', offset);
    await answers(['published', 'shared'], 404);
    if (!(publishes.deleted.finalized >= 1) || !(shares.deleted.succeeded >= 1)) throw new Error(`by its log it removed ${JSON.stringify([publishes.deleted, shares.deleted])}`);
    await answers(['unfinished'], 200);
    const { job: left, why } = await jobs.unfinished();
    if (left.status === 'finalized') throw new Error(`the job was to be unfinished: ${why}`);
    await holds(set.num, published.asset, 'first');
  });
}

// ───────────────────────── the run ─────────────────────────

const part = (title, work) => { console.log(`=== ${title} ===`); return check(`the part ran to its end: ${title}`, work); };
let set, plain, published;
try {
  const started = await part('Two extra nodes start', async () => {
    set = await addNode('all settings', SETTINGS, { publisher: { enabled: true }, queueRetention: retention('delete') });
    plain = await addNode('plain', {}, { publisher: { enabled: true } });
    return `node ${set.num} with the settings, node ${plain.num} without`;
  });
  if (started) {
    await part('Wallets, allowances, confirmations and fees', () => wallets(set, plain));
    await part('The base fee goes above the cap', async () => { published = await feeAboveCap(set, plain); });
    // One after the other: the first part stops the blocks for some seconds, for everybody.
    await part('Everything set at once: a graph from its creation to an update', () => allAtOnce(set));
    await part('An allowance without a limit', () => unlimited(plain));
    await part('Finished jobs of the queues are removed after their time', () => {
      if (!published) throw new Error('NOT RUN: no queued publish was finished before');
      return removal(set, published);
    });
  }
} finally {
  await check('the extra nodes are gone, and the base fee is as before', cleanUp);
}
process.exit(finish());
