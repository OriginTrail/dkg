/** Runs the test files of one machine with Blazegraph in place of the built-in store. */
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { controlBehaves, judge, needsAnotherTry, readTry, reasonOf } from './results.mjs';

const CONFIG = fileURLToPath(new URL('./vitest.config.mjs', import.meta.url));
/** A file that takes this long runs alone: others in its batch would lose their results with it. */
const LONG_SECONDS = 120;
const BATCH = 10;
const packageOf = (file) => file.split('/')[1];
const insidePackage = (file) => file.split('/').slice(2).join('/');

/** The order of the work: batches of files with the same config, then the long ones alone, the longest last. */
export function turnsOf(files) {
  const short = files.filter(({ seconds }) => seconds < LONG_SECONDS);
  const groups = Map.groupBy(short, ({ file, config }) => `${packageOf(file)} ${config}`);
  const batches = [...groups.values()].flatMap((group) =>
    Array.from({ length: Math.ceil(group.length / BATCH) }, (_, index) => group.slice(index * BATCH, (index + 1) * BATCH)));
  const long = files.filter(({ seconds }) => seconds >= LONG_SECONDS).sort((a, b) => a.seconds - b.seconds);
  return [...batches, ...long.map((one) => [one])];
}

/** Three times what these files usually take, but at least ten minutes and at most 45. */
export const minutesFor = (files) => Math.min(45, Math.max(10, Math.ceil(files.reduce((sum, { seconds }) => sum + seconds, 0) / 20)));

/**
 * `files`: this machine's part of the plan. `known`: the list. `server`: Blazegraph's address with its path. `minutes`:
 * after that nothing new starts. `root` has to be installed and built. Vitest's own output goes to files in `work`.
 * `keep` gets the results after every try, so that a machine that is stopped loses only the last one. It gets an empty
 * one first, in the place of what an earlier run left.
 */
export async function runFiles({ files, known, server, root, work, minutes, keep, log = console.log }) {
  mkdirSync(work, { recursive: true });
  keep({ control: true, files: {} });
  const began = Date.now();
  const end = began + minutes * 60_000;
  /** What the code under test makes a namespace with. */
  const namespace = execFileSync(process.execPath, ['packages/cli/blazegraph-image-metadata.cjs', '--namespace-xml', 'NAME'], { cwd: root, encoding: 'utf8' });
  let runs = 0;
  const note = (text) => log(`${String(Math.round((Date.now() - began) / 1000)).padStart(5)} s  ${text}`);

  /** One Vitest process, in a group of its own, so that its time limit also ends the test processes. */
  const vitest = (name, config, own, { store = 'blazegraph', workers = 2, control = false, limit }) => new Promise((done) => {
    const cwd = join(root, 'packages', name);
    runs += 1;
    const [report, use] = [resolve(work, `${runs}.json`), resolve(work, `${runs}.use`)];
    // An earlier run may have used the same folder.
    for (const file of [report, use]) rmSync(file, { force: true });
    const output = createWriteStream(resolve(work, `${runs}.log`));
    const entry = join(dirname(createRequire(join(cwd, 'package.json')).resolve('vitest/package.json')), 'vitest.mjs');
    const child = spawn(process.execPath, [entry, 'run', ...own.map(insidePackage), '--config', CONFIG], {
      cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1', BLAZEGRAPH_TESTS_CONFIG: config, BLAZEGRAPH_TESTS_STORE: store, BLAZEGRAPH_TESTS_SERVER: server,
        BLAZEGRAPH_TESTS_WORKERS: String(workers), BLAZEGRAPH_TESTS_CONTROL: control ? '1' : '', BLAZEGRAPH_TESTS_USE: use, BLAZEGRAPH_TESTS_NAMESPACE: namespace,
        BLAZEGRAPH_TESTS_REPORT: report },
    });
    child.stdout.pipe(output, { end: false });
    child.stderr.pipe(output, { end: false });
    const stop = (signal) => { try { process.kill(-child.pid, signal); } catch { /* It has ended. */ } };
    let late = false;
    const timer = setTimeout(() => { late = true; stop('SIGTERM'); setTimeout(() => stop('SIGKILL'), 10_000).unref(); }, limit * 60_000);
    child.on('error', () => { /* `close` follows. */ });
    child.on('close', () => {
      clearTimeout(timer);
      output.end();
      const used = existsSync(use) ? readFileSync(use, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
      done({ late, used, results: existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : {} });
    });
  });
  const records = Object.fromEntries(files.map(({ file }) => [file, {}]));
  /** One try of these files. What it shows goes into `slot` of their records and is kept before anything else starts. */
  const tryFiles = async (slot, own, options = {}) => {
    const limit = Math.max(1, Math.min(minutesFor(own), Math.ceil((end - Date.now()) / 60_000) + 10));
    const [{ file, config }] = own;
    const { late, used, results } = await vitest(packageOf(file), config, own.map((one) => one.file), { workers: own.length > 1 ? 2 : 1, limit, ...options });
    const found = new Map(own.map(({ file: one }) => [one, results[join(root, one)]]).filter(([, one]) => one).map(([one, result]) => [one, readTry(result)]).filter(([, one]) => one));
    note(`${packageOf(file)}: ${own.length === 1 ? insidePackage(file) : `${own.length} files`}${options.store ? ` on ${options.store}` : ''}, `
      + `${[...found.values()].reduce((sum, { red }) => sum + Object.keys(red).length, 0)} red${late ? `, stopped after ${limit} minutes` : ''}${found.size < own.length ? `, ${own.length - found.size} without a result` : ''}`);
    for (const [file, result] of found) records[file][slot] = result;
    // Also from a process that left no report. The most that one try opened counts.
    for (const { file, namespaces, makeMs } of used) {
      const record = records[file.replace(`${root}/`, '')];
      if (record) Object.assign(record, { namespaces: Math.max(record.namespaces ?? 0, namespaces), makeMs });
    }
    keep({ control: true, minutes: Math.round((Date.now() - began) / 6_000) / 10, files: records });
  };

  const behaves = async (store) => {
    const { results } = await vitest('query', 'vitest.config.ts', [], { workers: 1, control: true, store, limit: 5 });
    const ran = Object.values(results);
    const cases = ran.flatMap((one) => one.cases);
    const behaved = controlBehaves(cases, store);
    const shows = [...cases.map(({ name, state, message }) => `${name}: ${state}${message ? ` (${reasonOf(message)})` : ''}`), ...ran.flatMap(({ errors }) => errors.map(reasonOf))];
    note(`The control test ${behaved ? 'behaves' : 'does not behave'} as it should on ${store}${behaved ? '.' : `: ${shows.join('; ') || 'no result'}`}`);
    return behaved;
  };
  // The tests ask Blazegraph, and the comparison the built-in store. A run in which both are the same would excuse everything.
  // One slow moment must not cost the machine its night, so the control may fail once.
  for (const store of ['blazegraph', 'oxigraph']) if (!await behaves(store) && !await behaves(store)) return keep({ control: false, files: {} });

  const enough = () => Date.now() < end;
  for (const batch of turnsOf(files)) {
    if (!enough()) break;
    await tryFiles('first', batch);
    // One file that takes its test process down leaves the whole batch without a report.
    if (batch.length > 1) for (const one of batch) if (!records[one.file].first && enough()) await tryFiles('first', [one]);
  }
  for (const one of files) {
    const record = records[one.file];
    if (!record.first || !needsAnotherTry(record.first, known, one.file) || !enough()) continue;
    await tryFiles('second', [one]);
    if (judge(one.file, record, known).fresh.length && enough()) await tryFiles('oxigraph', [one], { store: 'oxigraph' });
  }
}
