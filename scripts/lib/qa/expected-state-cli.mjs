#!/usr/bin/env node
// Wait for a list of expected reads on a running devnet (see expected-state.mjs).
//
//   node scripts/lib/qa/expected-state-cli.mjs <expectations.json>
//     [--devnet-dir .devnet] [--api-port-base 9201] [--timeout-s 300] [--interval-s 3] [--out results.json]
//     [--through-restart N]
//   node scripts/lib/qa/expected-state-cli.mjs <results.json> --undelivered-shares MAX
//
// With --through-restart it is started before node N is restarted and reads only
// that node's expectations, all the time: every answer after the restart must be
// the expected rows or a retryable 503.
//
// With --undelivered-shares it reads nothing from the network. It prints the labels
// of the unmet reads in the results of an earlier call, when each is a share that
// did not arrive and there are at most MAX of them. Otherwise it exits with 1.
//
// Prints one line per expectation. Exit 0: all met. 1: a valid read showed
// another state at the deadline. 2: an unmet expectation was never validly
// read, or the arguments or the file are unusable.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  awaitExpectations, describeRestart, describeResult, expectationsExit, queryFor, restartExit, undeliveredShares, validateExpectations, watchRestart,
} from './expected-state.mjs';

function parseArgs(argv) {
  const options = { devnetDir: '.devnet', apiPortBase: 9201, timeoutS: 300, intervalS: 3, throughRestart: null, undeliveredShares: null, out: null, file: null };
  const names = { '--devnet-dir': 'devnetDir', '--api-port-base': 'apiPortBase', '--timeout-s': 'timeoutS', '--interval-s': 'intervalS', '--through-restart': 'throughRestart', '--undelivered-shares': 'undeliveredShares', '--out': 'out' };
  for (let i = 0; i < argv.length; i++) {
    const key = names[argv[i]];
    if (key) {
      if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value`);
      options[key] = argv[++i];
    } else if (argv[i].startsWith('--')) throw new Error(`unknown option ${argv[i]}`);
    else if (options.file === null) options.file = argv[i];
    else throw new Error(`unexpected argument ${argv[i]}`);
  }
  if (options.file === null) throw new Error('an expectations file is required');
  for (const key of ['apiPortBase', 'timeoutS', 'intervalS']) {
    const value = Number(options[key]);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`--${key} must be a positive number`);
    options[key] = value;
  }
  if (options.throughRestart !== null) {
    options.throughRestart = Number(options.throughRestart);
    if (!Number.isInteger(options.throughRestart) || options.throughRestart < 1) throw new Error('--through-restart must be a node number');
  }
  if (options.undeliveredShares !== null) {
    options.undeliveredShares = Number(options.undeliveredShares);
    if (!Number.isInteger(options.undeliveredShares) || options.undeliveredShares < 1) throw new Error('--undelivered-shares must be a positive number');
  }
  return options;
}

async function wait(expectations, read, options) {
  const results = await awaitExpectations({
    expectations, read, now: Date.now, sleep: delay,
    timeoutMs: options.timeoutS * 1000, intervalMs: options.intervalS * 1000,
  });
  for (const result of results) console.log(describeResult(result));
  if (options.out) {
    writeFileSync(options.out, `${JSON.stringify(results.map(({ expectation, met, afterMs, polls, last }) => ({
      label: expectation.label, node: expectation.node, contextGraphId: expectation.contextGraphId,
      view: expectation.view, subject: expectation.subject, expected: expectation.values,
      ...(expectation.tolerated?.length ? { tolerated: expectation.tolerated } : {}), met, afterMs, polls, last,
    })), null, 2)}\n`);
  }
  process.exitCode = expectationsExit(results);
}

try {
  const options = parseArgs(process.argv.slice(2));
  if (options.undeliveredShares !== null) {
    const labels = undeliveredShares(JSON.parse(readFileSync(options.file, 'utf8')), options.undeliveredShares);
    for (const label of labels ?? []) console.log(label);
    process.exit(labels === null ? 1 : 0);
  }
  const expectations = validateExpectations(JSON.parse(readFileSync(options.file, 'utf8')));
  const tokens = new Map();
  const tokenOf = node => {
    if (!tokens.has(node)) {
      const lines = readFileSync(join(options.devnetDir, `node${node}`, 'auth.token'), 'utf8').split('\n');
      tokens.set(node, lines.map(line => line.trim()).find(line => line && !line.startsWith('#')) ?? '');
    }
    return tokens.get(node);
  };
  const read = async expectation => {
    const response = await fetch(`http://127.0.0.1:${options.apiPortBase + expectation.node - 1}/api/query`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenOf(expectation.node)}`, 'content-type': 'application/json' },
      body: JSON.stringify(queryFor(expectation)),
      signal: AbortSignal.timeout(20_000),
    });
    return { transportExit: 0, httpStatus: response.status, body: await response.text() };
  };
  if (options.throughRestart !== null) {
    const own = expectations.filter(({ node }) => node === options.throughRestart);
    if (own.length === 0) throw new Error(`no expectation for node ${options.throughRestart}`);
    const seen = await watchRestart({
      expectations: own, read, now: Date.now, sleep: delay, timeoutMs: options.timeoutS * 1000,
      intervalMs: options.intervalS * 1000, settleMs: 5_000, downTimeoutMs: 120_000,
    });
    for (const line of describeRestart(seen)) console.log(line);
    if (options.out) writeFileSync(options.out, `${JSON.stringify(seen, null, 2)}\n`);
    process.exitCode = restartExit(seen);
  } else await wait(expectations, read, options);
} catch (error) {
  console.error(`expected-state: ${error.message}`);
  process.exitCode = 2;
}
