#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Which random-sampling proofs the devnet's Cores landed since a baseline.
//
// A Core appends every step of a proof to `node<N>/random-sampling.wal`. The
// file survives a daemon restart, unlike the counters of the status route, and
// it names the asset of each proof. A proof counts here only when
//   - its rows come after the baseline's line of that Core's file,
//   - its period began after the baseline's block, so the asset was drawn then,
//   - all four steps are there (challenge, extracted, built, submitted), and
//   - its transaction succeeded on the deployed RandomSampling contract.
//
//   baseline <devnetDir> <core>...            prints {"afterBlock":N,"lines":{"1":L,...}}
//   check <devnetDir> <baseline> <kaId|any> <every-core|any-core>
//     exit 0: the wanted proofs are there. 1: not yet. 2: cannot be read.
//     Prints {"asset":proof|null,"proofs":[...],"coresWithout":[...],"submitted":{...},"last":{...}}.
//     `submitted` is each core's number of submitted rows since the baseline, whatever
//     their period: what the core's own counter must have grown by at least.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const READ_ATTEMPTS = 3;
const STEPS = ['challenge', 'extracted', 'built', 'submitted'];
const journalPath = (devnetDir, core) => join(devnetDir, `node${core}`, 'random-sampling.wal');

/** Complete lines only: the last one may still be being written. */
function journalLines(devnetDir, core) {
  const file = journalPath(devnetDir, core);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1) : [];
}

function parseRows(lines) {
  return lines.flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
}

/** The proofs in one Core's rows whose period began after `afterBlock`, with all their steps in order. */
export function completeProofs(rows, afterBlock) {
  return rows.flatMap((row, end) => {
    if (row.status !== 'submitted' || !/^0x[0-9a-fA-F]{64}$/.test(row.txHash ?? '')) return [];
    if (!(Number(row.periodStartBlock) > afterBlock)) return [];
    const same = rows.slice(0, end + 1).filter(other => ['identityId', 'kaId', 'epoch', 'periodStartBlock']
      .every(key => other[key] === row[key]));
    let at = -1;
    const complete = STEPS.every(step => (at = same.findIndex((other, i) => i > at && other.status === step)) >= 0);
    return complete ? [{ identityId: row.identityId, kaId: row.kaId, cgId: row.cgId, epoch: row.epoch,
      periodStartBlock: row.periodStartBlock, txHash: row.txHash }] : [];
  });
}

/** What the wanted proofs are, given the landed ones: `kaId` or `any`, from every Core or from any. */
export function judge(proofs, cores, wantedKa, everyCore) {
  const asset = wantedKa === 'any' ? null : proofs.find(proof => proof.kaId === wantedKa) ?? null;
  const coresWithout = cores.filter(core => !proofs.some(proof => proof.core === core));
  const done = (wantedKa === 'any' || asset !== null)
    && (everyCore ? coresWithout.length === 0 : proofs.length > 0);
  return { done, asset, coresWithout };
}

async function readOnce(method, params) {
  const response = await fetch(`http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000),
  });
  const body = await response.json();
  if (body.error || !('result' in body)) throw new Error(JSON.stringify(body.error ?? body));
  return body.result;
}

/** One chain read. A busy chain may miss one: only the third failure in a row counts, and names the read. */
async function rpc(method, params) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await readOnce(method, params);
    } catch (error) {
      if (attempt === READ_ATTEMPTS) {
        throw new Error(`${method}(${params.join(', ')}) failed ${attempt} times in a row, last with: `
          + (error?.cause?.message || error?.message || error));
      }
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
  }
}

function randomSamplingAddress() {
  const { contracts } = JSON.parse(readFileSync(process.env.CONTRACTS_JSON, 'utf8'));
  const address = contracts.RandomSampling?.evmAddress;
  if (!address) throw new Error('RandomSampling is not in the deployment record');
  return address.toLowerCase();
}

async function baseline(devnetDir, cores) {
  const lines = Object.fromEntries(cores.map(core => [core, journalLines(devnetDir, core).length]));
  return { afterBlock: Number(await rpc('eth_blockNumber', [])), lines };
}

async function check(devnetDir, { afterBlock, lines }, wantedKa, everyCore) {
  const contract = randomSamplingAddress();
  const cores = Object.keys(lines);
  const proofs = [];
  const submitted = {};
  const last = {};
  for (const core of cores) {
    const rows = parseRows(journalLines(devnetDir, core).slice(lines[core]));
    submitted[core] = rows.filter(row => row.status === 'submitted').length;
    const latest = rows.at(-1);
    last[core] = latest ? `${latest.status} kaId=${latest.kaId ?? '-'} period=${latest.periodStartBlock}`
      + `${latest.error ? ` (${latest.error.code})` : ''}` : 'nothing since the baseline';
    for (const proof of completeProofs(rows, afterBlock)) {
      const receipt = await rpc('eth_getTransactionReceipt', [proof.txHash]);
      if (receipt?.status === '0x1' && receipt.to?.toLowerCase() === contract) proofs.push({ core, ...proof });
    }
  }
  const { done, ...verdict } = judge(proofs, cores, wantedKa, everyCore);
  return { done, answer: { ...verdict, proofs, submitted, last } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, devnetDir, ...rest] = process.argv.slice(2);
  try {
    if (command === 'baseline' && rest.length > 0) {
      console.log(JSON.stringify(await baseline(devnetDir, rest)));
    } else if (command === 'check' && rest.length === 3 && ['every-core', 'any-core'].includes(rest[2])) {
      const { done, answer } = await check(devnetDir, JSON.parse(rest[0]), rest[1], rest[2] === 'every-core');
      console.log(JSON.stringify(answer));
      process.exitCode = done ? 0 : 1;
    } else {
      throw new Error('usage: devnet-proof-journal.mjs baseline|check <devnetDir> ...');
    }
  } catch (error) {
    console.error(`devnet-proof-journal: ${error?.message ?? error}`);
    process.exitCode = 2;
  }
}
