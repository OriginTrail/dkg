#!/usr/bin/env node
//
// Who owns a published asset, and what a publish costs, on a running six-node
// devnet:
//
//   1. An asset changes its owner on the chain. An update signed by the former
//      owner is refused, one signed by the new owner is confirmed, and a third
//      node then holds the new content instead of the old.
//   2. The same in a private graph, with a second member. The update by the new
//      owner goes through the node of the former one. The member gets the new
//      version, and also what the former owner shares afterwards while the
//      member is off: that comes with the former owner's catalog, in which the
//      asset they gave away can't be renewed any more.
//   3. An update signed by the owner takes the version number of a share that
//      waits under the asset's name. The name can then be used for the next
//      version, and that one reaches a third node.
//   4. With a treasury and a fee of 5% set, a publish that a wallet pays itself
//      sends exactly that share of its cost to the treasury.
//   5. A publish by a wallet of a conviction account costs that account the
//      price less its discount, and the wallet nothing.
//
// Publishing goes through an Edge none of whose wallets belongs to a conviction
// account yet. The amounts are read from the events of the publish itself, so
// other traffic doesn't disturb them. The treasury settings are put back and
// the wallets leave the account at the end.
//
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE, HARDHAT_PORT, and ASSET_WAIT_SEC (180), the
// longest wait for an asset on another node.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { minedTransaction, publishOne, shareOne } from './lib/devnet-publish-one.mjs';
import { bare, checkRun, devnetFromEnv, everyStep, REPO_ROOT, until } from './lib/devnet-check-run.mjs';

const { ethers } = createRequire(join(REPO_ROOT, 'packages/evm-module/package.json'))('ethers');
const GRAPH = 'devnet-test', EDGES = [5, 6], THIRD_NODE = 3, FEE_BPS = 500n;
const ASSET_WAIT = Number(process.env.ASSET_WAIT_SEC || 180);
const rpcUrl = `http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`;
// The first account of every Hardhat chain; the devnet deploys its contracts with it.
const DEPLOYER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const stamp = Date.now().toString(36);
const devnet = devnetFromEnv();
const { check, finish } = checkRun();
const provider = new ethers.JsonRpcProvider(rpcUrl, { chainId: 31337, name: 'localhost' }, { staticNetwork: true, cacheTimeout: -1 });
const deployed = JSON.parse(readFileSync(join(REPO_ROOT, 'packages/evm-module/deployments/localhost_contracts.json'), 'utf8')).contracts;
const contract = (name, signer = provider) => new ethers.Contract(deployed[name].evmAddress,
  JSON.parse(readFileSync(join(REPO_ROOT, `packages/evm-module/abi/${name}.json`), 'utf8')), signer);
const assetsOnChain = contract('DKGKnowledgeAssets'), token = contract('Token');
const accounts = contract('DKGPublishingConvictionNFT'), conviction = contract('PublishingConviction');
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const trac = amount => `${ethers.formatEther(amount)} TRAC`;

/** The devnet's own throwaway wallets of a node. */
const walletsOf = node => JSON.parse(readFileSync(join(devnet.nodeDir(node), 'wallets.json'), 'utf8')).wallets;
const sent = async transaction => (await transaction).wait();
/** The events of one contract and name in a receipt. */
const eventsOf = (receipt, from, name) => receipt.logs.filter(log => same(log.address, from.target))
  .map(log => from.interface.parseLog(log)).filter(event => event?.name === name).map(event => event.args);

/** One new asset with one value, published through a node: its name, its subject, its id and the receipt. */
async function publish(node, what, contextGraphId = GRAPH) {
  const name = `${what}-${stamp}`, subject = `urn:ownership:${name}`;
  const done = await publishOne({ client: await devnet.client(node), name, contextGraphId,
    quads: content(subject, 'first'), receipt: hash => minedTransaction(rpcUrl, hash) });
  return { name, subject, contextGraphId, kaId: String(done.kaId), receipt: await provider.getTransactionReceipt(done.txHash) };
}
const content = (subject, value) => [{ subject, predicate: 'http://schema.org/name', object: JSON.stringify(value), graph: '' }];

/** Waits until a node's verifiable memory, or another view, holds this value for the subject, and no other. */
const holds = (node, { subject, contextGraphId }, value, view = 'verifiable-memory') => until(async () => {
  const { rows, error } = await devnet.rows(node, { contextGraphId, view,
    sparql: `SELECT DISTINCT ?v WHERE { <${subject}> <http://schema.org/name> ?v }` });
  const values = rows?.map(row => bare(row.v).replace(/^"|"$/g, ''));
  return { ok: values?.length === 1 && values[0] === value, why: error ?? `node ${node} holds [${values}]` };
}, ASSET_WAIT);

/** An update of the asset, signed with this key, sent to a node. */
function update(node, { kaId, subject, contextGraphId }, value, key) {
  const quads = content(subject, value);
  const sealed = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/devnet-update-seal.mjs'), '--key', key, '--ka-id', kaId, '--quads-json', JSON.stringify(quads)],
    { encoding: 'utf8', env: { ...process.env, RPC_URL: rpcUrl } });
  const { ok, error, precomputedUpdateAttestation } = JSON.parse(sealed.stdout || '{"error":"no answer"}');
  if (!ok) throw new Error(`the update could not be signed: ${error}`);
  return devnet.api(node, 'POST', '/api/update', { kaId, contextGraphId, quads, precomputedUpdateAttestation }, { timeoutMs: 180_000 });
}

async function ownership(payer, other) {
  const next = walletsOf(other)[0];
  const asset = await publish(payer, 'owner');
  const former = await ownerOf(asset.kaId);
  await holds(other, asset, 'first');
  await holds(THIRD_NODE, asset, 'first');

  const moved = await check('the asset changes its owner', () => transfer(asset, former, next));
  if (!moved) throw new Error('without a new owner there is nothing more to check');
  await check('an update signed by the former owner is refused', async () => {
    const root = await assetsOnChain.getLatestMerkleRoot(asset.kaId);
    const answer = await update(payer, asset, 'by the former owner', former.privateKey);
    if (answer.status !== 403 || answer.json?.code !== 'KA_UPDATE_AUTHOR_NOT_OWNER') throw new Error(`HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
    if (await assetsOnChain.getLatestMerkleRoot(asset.kaId) !== root) throw new Error('the chain has new content all the same');
  });
  await check('an update signed by the new owner is confirmed, and replaces the content on another node', async () => {
    await updateAsOwner(other, asset, next);
    await holds(THIRD_NODE, asset, 'second');
  });
}

async function transfer({ kaId }, from, to) {
  const signer = new ethers.Wallet(from.privateKey, provider);
  await sent(assetsOnChain.connect(signer)['safeTransferFrom(address,address,uint256)'](from.address, to.address, kaId));
  const owner = await assetsOnChain.ownerOf(kaId);
  if (!same(owner, to.address)) throw new Error(`the chain names ${owner}, not ${to.address}`);
}

/** The value 'second', signed by the owner and sent to a node: confirmed there, and theirs on the chain. */
async function updateAsOwner(node, asset, owner) {
  const answer = await update(node, asset, 'second', owner.privateKey);
  if (answer.status !== 200 || answer.json?.status !== 'confirmed') throw new Error(`HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
  if (!(await minedTransaction(rpcUrl, answer.json.txHash)).ok) throw new Error(`the chain has no successful transaction ${answer.json.txHash}`);
  const author = await assetsOnChain.getLatestMerkleRootAuthor(asset.kaId);
  if (!same(author, owner.address)) throw new Error(`the chain names ${author} as the author of the update`);
}

async function devnetSh(...args) {
  const { status, output } = await devnet.devnetSh(args);
  if (status !== 0) throw new Error(`devnet.sh ${args.join(' ')}: ${output.slice(-300)}`);
}

/**
 * A member the graph names already asks to join it, and follows it once its own
 * node knows the members. Without that request the node gets what is published,
 * but never the definition of the graph, and so nothing from its shared memory.
 */
async function joinGraph(member, curator, id, theirs, own) {
  await devnet.connect(member, curator);
  const route = `/api/context-graph/${encodeURIComponent(id)}`;
  const { delegation } = await devnet.ask(member, 'POST', `${route}/sign-join`, {});
  await until(async () => {
    const answer = await devnet.api(member, 'POST', `${route}/request-join`, { delegation, curatorPeerId: own.peerId });
    return { ok: answer.status === 200 && answer.json?.alreadyMember === true, why: `the request to join got HTTP ${answer.status} ${answer.text.slice(0, 200)}` };
  }, 120, 10_000);
  await until(async () => {
    const answer = await devnet.api(member, 'GET', `${route}/participants`);
    return { ok: answer.json?.allowedAgents?.some(agent => same(agent, theirs.agentAddress)) === true, why: `the members on node ${member}: HTTP ${answer.status} ${answer.text.slice(0, 200)}` };
  }, 120);
  await until(async () => {
    const answer = await devnet.api(member, 'POST', '/api/context-graph/subscribe', { contextGraphId: id, includeSharedMemory: true });
    return { ok: answer.status === 200, why: `HTTP ${answer.status} ${answer.text.slice(0, 200)}` };
  }, 120, 5000);
}

async function privateGraph(curator, member) {
  const [own, theirs] = await Promise.all([curator, member].map(node => devnet.ask(node, 'GET', '/api/agent/identity')));
  const next = walletsOf(member)[0];
  let asset, former;
  const ready = await check(`node ${member} is a member of a private graph and holds an asset published there`, async () => {
    const id = `${own.agentAddress}/ownership-${stamp}`;
    const made = await devnet.ask(curator, 'POST', '/api/context-graph/create', { id, name: `ownership ${stamp}`,
      accessPolicy: 1, publishPolicy: 0, allowedAgents: [own.agentAddress, theirs.agentAddress], register: true });
    if (made.created !== id || !made.onChainId) throw new Error(`the graph was not created and registered: ${JSON.stringify(made).slice(0, 300)}`);
    await joinGraph(member, curator, id, theirs, own);
    asset = await publish(curator, 'private-owner', id);
    former = await ownerOf(asset.kaId);
    await holds(member, asset, 'first');
  });
  if (!ready) throw new Error('without the asset on both nodes there is nothing to transfer');

  const updated = await check('its new owner updates it through the node of the former one, and the member gets the new version', async () => {
    await transfer(asset, former, next);
    await updateAsOwner(curator, asset, next);
    await holds(member, asset, 'second');
  });
  if (!updated) throw new Error('without the update the catalog of the former owner is not put to the test');

  await check('the member gets what the former owner shares afterwards, while the member is off', async () => {
    const name = `after-transfer-${stamp}`, shared = { subject: `urn:ownership:${name}`, contextGraphId: asset.contextGraphId };
    await devnetSh('stop-node', String(member));
    try {
      await until(() => {
        const open = devnet.nodePorts(member).filter(port => devnet.listening(port));
        return { ok: open.length === 0, why: `node ${member} still listens on ${open}` };
      }, 60);
      await shareOne({ client: await devnet.client(curator), name, contextGraphId: asset.contextGraphId, quads: content(shared.subject, 'shared') });
      await holds(curator, shared, 'shared', 'shared-working-memory');
    } finally {
      await devnetSh('restart-node', String(member));
    }
    await devnet.connect(member, curator);
    await holds(member, shared, 'shared', 'shared-working-memory');
    await holds(member, asset, 'second');
  });
}

/** The update goes to the API with the asset's number, while a share of the next version waits under the asset's name. */
async function updateBesideShare(node) {
  const asset = await publish(node, 'named'), { name, subject, contextGraphId } = asset;
  const client = await devnet.client(node), next = value => ({ client, name, contextGraphId, quads: content(subject, value) });
  const updated = await check('an update takes the version number of a share that waits under the name of the asset', async () => {
    // pull-from opens the published asset; discard drops the copied triples, so the new draft holds the new one only.
    for (const [verb, options] of [['pull-from', { layer: 'vm', onConflict: 'replace' }], ['discard', {}]]) {
      const answer = await devnet.settled(node, 'POST', `/api/knowledge-assets/${name}/wm/${verb}`, { contextGraphId, ...options });
      if (answer.status !== 200) throw new Error(`${verb}: HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
    }
    await shareOne(next('waiting'));
    await holds(node, asset, 'waiting', 'shared-working-memory');
    await updateAsOwner(node, asset, await ownerOf(asset.kaId));
    await holds(THIRD_NODE, asset, 'second');
  });
  if (!updated) return;
  await check('the name can be used for the next version, which another node gets', async () => {
    await publishOne({ ...next('third'), receipt: hash => minedTransaction(rpcUrl, hash) });
    await holds(node, asset, 'third');
    await holds(THIRD_NODE, asset, 'third');
  });
}

/** The devnet wallet that owns the asset on the chain. */
async function ownerOf(kaId) {
  const owner = await assetsOnChain.ownerOf(kaId);
  const wallet = devnet.nodeNumbers().flatMap(walletsOf).find(({ address }) => same(address, owner));
  if (!wallet) throw new Error(`the owner ${owner} of asset ${kaId} is no wallet of this devnet`);
  return wallet;
}

async function treasuryFee(payer) {
  const settings = contract('ParametersStorage', new ethers.Wallet(DEPLOYER_KEY, provider));
  const before = [await settings.protocolTreasury(), await settings.protocolTreasuryFee()];
  const treasury = ethers.getAddress(ethers.hexlify(ethers.randomBytes(20))); // only receives, so nobody needs its key
  try {
    await sent(settings.setProtocolTreasury(treasury));
    await sent(settings.setProtocolTreasuryFee(FEE_BPS));
    await check('a publish that a wallet pays itself sends 5% of its cost to the treasury', async () => {
      const { receipt } = await publish(payer, 'fee');
      const paid = eventsOf(receipt, token, 'Transfer').filter(({ from }) => same(from, receipt.from));
      const total = paid.reduce((sum, { value }) => sum + value, 0n);
      const fee = paid.filter(({ to }) => same(to, treasury)).reduce((sum, { value }) => sum + value, 0n);
      const due = (total * FEE_BPS) / 10_000n;
      if (due === 0n || fee !== due) throw new Error(`of ${trac(total)} the treasury got ${trac(fee)}, due were ${trac(due)}`);
      if (await token.balanceOf(treasury) < fee) throw new Error('the treasury does not hold its share');
      return `${trac(fee)} of ${trac(total)}`;
    });
  } finally {
    await everyStep([() => sent(settings.setProtocolTreasury(before[0])), () => sent(settings.setProtocolTreasuryFee(before[1]))]);
  }
}

async function discount(payer) {
  const committed = ethers.parseEther('500000');
  const holder = new ethers.Wallet(ethers.id(`devnet fee discount ${stamp}`), provider); // new in every run: an account is locked for good
  await provider.send('hardhat_setBalance', [holder.address, ethers.toQuantity(ethers.parseEther('100'))]);
  // The balances of the token are the mapping in its storage slot 1.
  const slot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [holder.address, 1n]));
  await provider.send('hardhat_setStorageAt', [token.target, slot, ethers.toBeHex(committed, 32)]);
  if (await token.balanceOf(holder.address) !== committed) throw new Error('the new wallet could not be given TRAC');
  await sent(token.connect(holder).approve(accounts.target, committed));
  const own = accounts.connect(holder);
  const [{ accountId, discountBps }] = eventsOf(await sent(own.createAccount(committed, 0n)), conviction, 'AccountCreated');
  const joined = [];
  try {
    for (const { address } of walletsOf(payer)) {
      await sent(own.registerAgent(accountId, address));
      joined.push(address);
    }
    await check('a publish of a conviction account costs the price less its discount, and its wallet nothing', async () => {
      const window = await accounts.getCurrentBillingWindow(accountId);
      const spentBefore = await accounts.windowSpent(accountId, window);
      const { receipt } = await publish(payer, 'discount');
      const [cost] = eventsOf(receipt, conviction, 'CostCovered').filter(event => event.accountId === accountId);
      if (!cost) throw new Error(`the account did not pay; the publish came from ${receipt.from}`);
      const due = (cost.baseCost * (10_000n - discountBps)) / 10_000n;
      if (discountBps === 0n || due === 0n || due >= cost.baseCost) throw new Error(`no discount to check: ${discountBps} bps of ${trac(cost.baseCost)}`);
      if (cost.discountedCost !== due) throw new Error(`the account paid ${trac(cost.discountedCost)}, due were ${trac(due)}`);
      const spent = await accounts.windowSpent(accountId, window) - spentBefore;
      if (spent !== due) throw new Error(`the account's spending grew by ${trac(spent)}, not by ${trac(due)}`);
      if (eventsOf(receipt, token, 'Transfer').some(({ from }) => same(from, receipt.from))) throw new Error('the wallet paid as well');
      return `${trac(due)} instead of ${trac(cost.baseCost)}`;
    });
  } finally {
    await everyStep(joined.map(address => () => sent(own.deregisterAgent(accountId, address))));
  }
}

console.log('=== The Edge that publishes ===');
let payer;
await check('an Edge pays its publishes itself', async () => {
  for (const node of EDGES) {
    const joined = await Promise.all(walletsOf(node).map(({ address }) => accounts.agentToAccountId(address)));
    if (joined.every(account => account === 0n)) { payer = node; return `node ${node}`; }
  }
  throw new Error(`the wallets of nodes ${EDGES.join(' and ')} belong to conviction accounts already; run this on a fresh devnet`);
});
if (payer !== undefined) {
  console.log('=== A new owner ===');
  const other = EDGES.find(node => node !== payer);
  await check('the part ran to its end', () => ownership(payer, other));
  console.log('=== A new owner in a private graph ===');
  await check('the part ran to its end', () => privateGraph(payer, other));
  console.log('=== An update beside a share ===');
  await check('the part ran to its end', () => updateBesideShare(payer));
  console.log('=== The fee of the treasury ===');
  await check('the part ran to its end', () => treasuryFee(payer));
  console.log('=== The discount of a conviction account ===');
  await check('the part ran to its end', () => discount(payer));
}
provider.destroy();
process.exitCode = finish();
