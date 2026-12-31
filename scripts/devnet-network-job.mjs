#!/usr/bin/env node
// Results and logs of the workflow "Network tests" (.github/workflows/network-tests.yml).
//   stores              fail unless nodes 3 and 4 of the running devnet use Blazegraph
//   mask                copy standard input to standard output, masked
//   save                write the job's result file and its masked logs
//   save-devnet NAME    write only the masked logs of the devnet, as NAME, before a suite replaces it
//   summary DIR         write the table of the whole run from the result files in DIR
// `save` never fails because of a failed suite. `summary` does, except for the suites that only warn in the nightly.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readSuites } from './lib/qa/devnet-suites.mjs';
import { collectSecrets, createMasker, saveLogs } from './lib/qa/network-logs.mjs';
import { annotations, jobResult, nodeStores, runTable, storeProblem, storesInWords, summarizeRun } from './lib/qa/network-report.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const { env } = process;
const devnet = env.DEVNET_DIR || join(ROOT, '.devnet');
const [command, argument] = process.argv.slice(2);
const needed = (name) => { if (!env[name]) throw new Error(`${name} is not set`); return env[name]; };
// What `save-devnet` has to hide, for `save`: suite logs name the keys of a network that is gone by then.
// It is in the folder of the raw output, which is never uploaded, and its name is not one that saveLogs copies.
const hiddenBefore = () => join(needed('NETWORK_WORK'), 'hidden-values.json');

if (command === 'stores') {
  const stores = nodeStores(devnet), problem = storeProblem(stores);
  console.log(`Stores: ${storesInWords(stores)}`);
  if (problem) { console.error(`::error::${problem}`); process.exitCode = 1; }
} else if (command === 'mask') {
  const mask = createMasker(collectSecrets(devnet));
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) console.log(mask(line));
} else if (command === 'save') {
  const work = needed('NETWORK_WORK'), out = needed('NETWORK_OUT'), job = JSON.parse(needed('JOB'));
  const reports = join(work, 'results'), problemFile = join(work, 'problem.txt');
  const result = jobResult({
    name: job.name, suites: job.suites, network: job.network, attempt: Number(env.GITHUB_RUN_ATTEMPT || 1), stores: nodeStores(devnet),
    reportDirs: existsSync(reports) ? readdirSync(reports, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => join(reports, name)) : [],
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
    version: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version,
    problem: existsSync(problemFile) ? readFileSync(problemFile, 'utf8').trim() : null,
  });
  // The result first: the table needs it even when a log cannot be saved.
  mkdirSync(join(out, 'result'), { recursive: true });
  writeFileSync(join(out, 'result', `${job.name}.json`), `${JSON.stringify(result, null, 2)}\n`);
  const before = existsSync(hiddenBefore()) ? JSON.parse(readFileSync(hiddenBefore(), 'utf8')) : [];
  const count = await saveLogs({ devnet, run: work }, join(out, 'logs'), createMasker([...collectSecrets(devnet), ...before]));
  console.log(`${count} logs saved`);
} else if (command === 'save-devnet' && /^devnet-[\w-]+$/.test(argument ?? '')) {
  // With the keys of this devnet: the next one has others.
  const secrets = collectSecrets(devnet);
  writeFileSync(hiddenBefore(), JSON.stringify(secrets), { mode: 0o600 });
  const count = await saveLogs({ [argument]: devnet }, join(needed('NETWORK_OUT'), 'logs'), createMasker(secrets));
  console.log(`${count} logs saved as ${argument}`);
} else if (command === 'summary') {
  const results = existsSync(argument) ? readdirSync(argument).filter((name) => name.endsWith('.json')).map((name) => JSON.parse(readFileSync(join(argument, name), 'utf8'))) : [];
  const run = summarizeRun(JSON.parse(needed('JOBS')), results, needed('COMMIT'), needed('NETWORK_RESULT'), readSuites(), Number(env.GITHUB_RUN_ATTEMPT || 1));
  const table = runTable(run);
  writeFileSync('network-tests.json', `${JSON.stringify(run, null, 2)}\n`);
  writeFileSync('network-tests.md', table);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, table);
  console.log(table);
  for (const line of annotations(run)) console.log(line);
  process.exitCode = run.passed ? 0 : 1;
} else throw new Error('usage: devnet-network-job.mjs stores|mask|save|save-devnet NAME|summary DIR');
