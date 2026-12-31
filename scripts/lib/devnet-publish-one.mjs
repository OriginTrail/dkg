#!/usr/bin/env node
// Publishes one new asset through a devnet node, for a probe that has to know
// whether the node can still write to the chain, and through which contract:
//
//   node scripts/lib/devnet-publish-one.mjs <node> <name prefix> [--within <seconds>] [--to <contract>] [--settle]
//
// It creates and shares the draft, follows the share's answers as a client does
// (scripts/devnet-soak-rs-share.mjs), publishes, and requires a confirmed
// transaction that the chain itself knows as successful. With --to that
// transaction must have been sent to the given contract. One attempt, unless
// --within gives a time to go on trying in, each time with a new asset. With
// --settle the assets of the failed attempts are published as well afterwards,
// as far as the chain takes them; the others stay shared.
// DEVNET_DIR, HARDHAT_PORT and CONTEXT_GRAPH (devnet-test) as in the probes.
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { clientAnswer } from '../devnet-soak-rs-publisher.mjs';
import { followShareJob, shareWithClientRule } from '../devnet-soak-rs-share.mjs';
import { startedDirectly } from './started-directly.mjs';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../../..');
const RETRY_MS = 5_000;

/** The transaction's target and outcome, as the chain gives them. */
export async function minedTransaction(rpcUrl, hash) {
  const response = await fetch(rpcUrl, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [hash] }),
  });
  const { result } = await response.json();
  return { to: result?.to ?? null, ok: result?.status === '0x1' };
}

/** A new asset, drafted and shared the way a client does it; throws with the node's last words when it isn't. */
export async function shareOne({ client, name, contextGraphId, subGraphName, sleep = delay,
  quads = [{ subject: `urn:devnet:${name}`, predicate: 'http://schema.org/name', object: JSON.stringify(name), graph: '' }] }) {
  const lines = [];
  const log = line => { lines.push(line); };
  const place = subGraphName ? { subGraphName } : {};
  const shared = await shareWithClientRule({ contextGraphId, name, quads, log, sleep,
    create: (graph, asset, options) => clientAnswer(() => client.createKnowledgeAsset(graph, asset, { ...options, ...place })),
    share: (graph, asset) => clientAnswer(() => client.knowledgeAssetShare(graph, asset, place)),
    follow: job => followShareJob(job, { budgetMs: 180_000, log,
      readJob: (reference, options) => client.knowledgeAssetShareJob(reference, options) }) });
  if (!shared) throw new Error(`the share did not finish: ${lines.at(-1)}`);
}

/** Publishes a shared asset; throws unless the node says confirmed and the chain knows the transaction. */
export async function publishShared({ client, name, contextGraphId, subGraphName, receipt, to }) {
  const answer = await clientAnswer(() => client.knowledgeAssetPublish(contextGraphId, name, subGraphName ? { subGraphName } : {}));
  const { status, txHash, kaId } = answer.body ?? {};
  if (status !== 'confirmed' || !txHash) {
    throw new Error(`the publish was not confirmed: ${answer.error ?? `HTTP ${answer.status} ${JSON.stringify(answer.body)}`}`.slice(0, 600));
  }
  const mined = await receipt(txHash);
  if (!mined.ok) throw new Error(`the chain has no successful transaction ${txHash}`);
  if (to && mined.to?.toLowerCase() !== to.toLowerCase()) throw new Error(`transaction ${txHash} went to ${mined.to}, not to ${to}`);
  return { txHash, to: mined.to, kaId };
}

/** One new asset from draft to confirmed. */
export async function publishOne(asset) {
  await shareOne(asset);
  return publishShared(asset);
}

/** Publishes the shared assets `names` too, each in up to three turns. Resolves with those that stay shared. */
export async function publishLeftovers({ names, sleep = delay, log = line => console.log(line), ...place }) {
  const stay = [];
  for (const name of names) {
    let refusal;
    for (let turn = 1; turn <= 3; turn += 1) {
      if (turn > 1) await sleep(RETRY_MS);
      refusal = await publishShared({ ...place, name }).then(() => undefined, error => error.message);
      if (refusal === undefined) break;
    }
    if (refusal !== undefined) stay.push(name);
    log(refusal === undefined ? `published ${name} as well` : `${name} stays shared: ${refusal}`);
  }
  return stay;
}

async function main(args) {
  const settle = args.includes('--settle');
  const [node, prefix, ...rest] = args.filter(arg => arg !== '--settle');
  const options = {};
  for (let i = 0; i < rest.length; i += 2) options[rest[i]] = rest[i + 1];
  const within = Number(options['--within'] ?? 0), to = options['--to'];
  if (!/^\d+$/.test(node ?? '') || !prefix || !Number.isFinite(within)
    || Object.entries(options).some(([key, value]) => !['--within', '--to'].includes(key) || !value)) {
    throw new Error('usage: devnet-publish-one.mjs <node> <name prefix> [--within <seconds>] [--to <contract>] [--settle]');
  }
  const { ApiClient } = await import(pathToFileURL(join(REPO_ROOT, 'packages/cli/dist/api-client.js')).href);
  const home = join(process.env.DEVNET_DIR || join(REPO_ROOT, '.devnet'), `node${node}`);
  const rpcUrl = `http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`;
  const contextGraphId = process.env.CONTEXT_GRAPH || 'devnet-test', receipt = hash => minedTransaction(rpcUrl, hash);
  const started = Date.now(), failed = [];
  for (let attempt = 1; ; attempt += 1) {
    const name = `${prefix}-${started}-${attempt}`;
    try {
      const client = await ApiClient.connect({ connection: { home, port: 'home' } });
      const done = await publishOne({ client, name, contextGraphId, to, receipt });
      console.log(`published ${name} through node ${node} after ${Math.round((Date.now() - started) / 1000)}s: ${done.txHash} to ${done.to}`);
      if (settle) await publishLeftovers({ client, names: failed, contextGraphId, to, receipt });
      return;
    } catch (error) {
      console.log(`attempt ${attempt} (${name}): ${error.message}`);
      failed.push(name);
      if (Date.now() + RETRY_MS >= started + within * 1000) {
        throw new Error(`node ${node} published nothing${to ? ` through ${to}` : ''} in ${attempt} attempt(s)`);
      }
      await delay(RETRY_MS);
    }
  }
}
if (startedDirectly(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
