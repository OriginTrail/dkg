#!/usr/bin/env node
/**
 * All test files with Blazegraph in place of the built-in store: what .github/workflows/blazegraph-tests.yml starts.
 * scripts/lib/qa/README.md, "All test files on Blazegraph", says how to read a night and how to try one file here.
 *
 *   blazegraph-tests.mjs plan PLAN              $FILES (all, or paths), $MACHINES. Writes PLAN and prints the machines.
 *   blazegraph-tests.mjs run PLAN MACHINE OUT   $BLAZEGRAPH_TESTS_SERVER, $MINUTES. Needs an installed and built checkout.
 *   blazegraph-tests.mjs summary PLAN RESULTS OUT   $COMMIT, $IMAGE. Exits with 1 when something new failed or did not run.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverVitestFiles } from './ci/discover-vitest-files.mjs';
import { chosen, isAll, planMachines, testFiles } from './lib/qa/blazegraph-tests/plan.mjs';
import { nextList, nightPage } from './lib/qa/blazegraph-tests/results.mjs';
import { runFiles } from './lib/qa/blazegraph-tests/run.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
/** Writes beside the file and renames, so a machine that is stopped meanwhile leaves the results it had. */
const save = (file, value) => {
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(`${file}.part`, `${JSON.stringify(value, null, 1)}\n`);
  renameSync(`${file}.part`, file);
};
const known = () => json(join(root, 'scripts/lib/qa/blazegraph-tests/known.json'));
const [command, ...args] = process.argv.slice(2);

function plan([file]) {
  const choice = process.env.FILES ?? '';
  const files = testFiles({
    root,
    configs: (name) => readdirSync(join(root, 'packages', name)),
    listFiles: (name, config) => discoverVitestFiles(join(root, 'packages', name), { config }),
  });
  const machines = planMachines(chosen(files, choice, known().skip), files,
    json(join(root, 'scripts/lib/qa/blazegraph-tests/seconds.json')), Number(process.env.MACHINES || 20), readFileSync(join(root, '.nvmrc'), 'utf8').trim());
  save(file, { id: randomUUID(), all: isAll(choice), machines });
  for (const { machine, node, files: own } of machines) {
    console.log(`Machine ${machine}, Node ${node}: ${own.length} files, about ${Math.round(own.reduce((sum, { seconds }) => sum + seconds, 0) / 60)} minutes`);
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `machines=${JSON.stringify(machines.map(({ machine, node }) => ({ machine, node })))}\n`);
}

async function run([file, number, out]) {
  const { id, machines } = json(file);
  const { machine, files } = machines.find((one) => one.machine === Number(number));
  const keep = (result) => {
    save(join(out, 'result', `machine-${machine}.json`), { plan: id, machine, ...result });
    if (!result.control) process.exitCode = 1;
  };
  await runFiles({ files, known: known(), server: process.env.BLAZEGRAPH_TESTS_SERVER, root, work: join(out, 'work'),
    minutes: Number(process.env.MINUTES || 100), keep });
}

function summary([file, results, out]) {
  const { id, all, machines: planned } = json(file);
  const found = existsSync(results) ? readdirSync(results).filter((one) => one.endsWith('.json')).map((one) => json(join(results, one))) : [];
  // The folder may still hold what a machine found with an earlier plan.
  const machines = found.filter((one) => one.plan === id);
  const { text, problems, judged, missing, withStore } = nightPage({ commit: process.env.COMMIT ?? 'unknown', image: process.env.IMAGE ?? 'unknown', plan: planned, machines,
    known: known(), all, gone: Object.keys(known().red).filter((one) => !existsSync(join(root, one))) });
  save(join(out, 'results.json'), { problems, missing, files: Object.fromEntries(judged) });
  save(join(out, 'known.json'), { ...nextList(known(), judged), ...(all ? { withStore } : {}) });
  const seconds = machines.flatMap(({ files }) => Object.entries(files)).filter(([, { first }]) => first?.seconds >= 15);
  save(join(out, 'seconds.json'), Object.fromEntries(seconds.map(([one, { first }]) => [one, Math.round(first.seconds)]).sort(([a], [b]) => (a < b ? -1 : 1))));
  writeFileSync(join(out, 'blazegraph-tests.md'), text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text.slice(0, 900_000));
  console.log(text.slice(0, 60_000));
  for (const problem of problems) console.log(`::error title=Tests on Blazegraph::${problem}`);
  if (problems.length) process.exitCode = 1;
}

const commands = { plan, run, summary };
if (!Object.hasOwn(commands, command ?? '')) { console.error('Usage: blazegraph-tests.mjs plan|run|summary, see the first lines of this file'); process.exitCode = 2; } else await commands[command](args);
