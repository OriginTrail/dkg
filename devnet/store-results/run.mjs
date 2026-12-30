// run.mjs JOBS NAME OUT WORK: from the root of a built checkout, runs the test files of one machine with Blazegraph as their store ($LANE_BLAZEGRAPH).
// A file with a failed case runs a second time, alone and on fresh namespaces; in the new version, what is still red runs once more on Oxigraph. Everything goes to OUT/results.json.
// $LANE_FORCE_CONFIG: one config for all files (local tries on the sources). The exit code is 1 only when the control test did not behave or nothing ran.
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const [jobsFile, name, out, work] = process.argv.slice(2), root = process.cwd(), tools = dirname(fileURLToPath(import.meta.url)), began = Date.now();
const { version, files } = JSON.parse(readFileSync(jobsFile, 'utf8')).find((job) => job.name === name), END = began + Number(process.env.LANE_MINUTES || 90) * 60_000, HARD_END = END + 20 * 60_000;
for (const dir of [out, work]) mkdirSync(dir, { recursive: true });
const base = process.env.LANE_BLAZEGRAPH, usage = join(resolve(work), 'usage.jsonl'), PER_CASE = 4_000, FORCED = process.env.LANE_FORCE_CONFIG; let count = 0;
const packageOf = (file) => file.split('/')[1], inside = (file) => file.split('/').slice(2).join('/');
const note = (text) => console.log(`${String(Math.round((Date.now() - began) / 1000)).padStart(5)} s  ${text}`);
function vitest(pkg, args, env, minutes) {
  return new Promise((done) => {
    const cwd = join(root, 'packages', pkg), log = join(work, `run-${++count}.log`), stream = createWriteStream(log);
    // A group of its own, so that the limit ends the test processes, too.
    const child = spawn(process.execPath, [join(dirname(createRequire(join(cwd, 'package.json')).resolve('vitest/package.json')), 'vitest.mjs'), ...args], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let text = '', late = false; child.stdout.on('data', (d) => { if (text.length < 5_000_000) text += d; }); child.stdout.pipe(stream, { end: false }); child.stderr.pipe(stream, { end: false });
    const stop = (signal) => { try { process.kill(-child.pid, signal); } catch { /* it has ended */ } }, timer = setTimeout(() => { late = true; stop('SIGTERM'); setTimeout(() => stop('SIGKILL'), 10_000).unref(); }, minutes * 60_000);
    child.on('close', (code) => { clearTimeout(timer); stream.end(); done({ code, late, text, log }); });
  });
}
/** Runs files of one package with one of its configs; answers file → { cases, error, ms }. */
async function lane(pkg, config, list, { store = 'blazegraph', workers = 2, minutes = Math.max(30, FILE_MINUTES) } = {}) {
  const report = join(resolve(work), `report-${count + 1}.json`);
  const { code, late, log } = await vitest(pkg, ['run', ...list.map(inside), '--config', join(tools, 'lane.config.mjs'), '--reporter=json', `--outputFile.json=${report}`],
    { LANE_CONFIG: FORCED ?? config, LANE_CHECKOUT: root, LANE_STORE: store, LANE_WORKERS: String(workers), LANE_OUT: resolve(work) }, minutes);
  const found = {};
  for (const result of existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')).testResults : []) {
    const file = list.find((one) => result.name === join(root, one)); if (!file) continue;
    const cases = {}; for (const c of result.assertionResults) { const key = [...c.ancestorTitles, c.title].join(' > '); if (cases[key]?.status !== 'failed') cases[key] = { status: c.status, ...(c.status === 'failed' ? { message: (c.failureMessages ?? []).join('\n').slice(0, PER_CASE) } : {}) }; }
    found[file] = { cases, ms: Math.round(result.endTime - result.startTime), ...(result.status === 'failed' && !Object.values(cases).some(({ status }) => status === 'failed') ? { error: String(result.message || 'the file failed outside its cases').slice(0, PER_CASE) } : {}) };
  }
  note(`${pkg}, ${config}, ${store}: ${Object.keys(found).length} of ${list.length} files, exit ${code}${late ? `, stopped after ${minutes} minutes` : ''}`);
  if (Object.keys(found).length < list.length) console.log(readFileSync(log, 'utf8').split('\n').slice(-25).join('\n').slice(0, 4_000));
  return found;
}
/** One or two files get the time that a very long one needs on this store. */
const FILE_MINUTES = files.length <= 2 ? 80 : 20;
/** The long ones of an earlier run (seconds) run alone, with three times that time: ten others in their batch would lose their turn with them. */
const times = JSON.parse(readFileSync(join(tools, 'times.json'), 'utf8')), isLong = (file) => (times[file]?.[0] ?? 0) >= 240, minutesOf = (file) => Math.max(1, Math.min(Math.max(FILE_MINUTES, Math.min(80, Math.ceil((times[file]?.[0] ?? 0) / 20))), Math.floor((HARD_END - Date.now()) / 60_000)));
const redCases = (r) => (r ? [...Object.entries(r.cases).filter(([, c]) => c.status === 'failed').map(([key]) => key), ...(r.error ? ['(the file itself)'] : [])] : []);

// The control: two cases pass and one fails, for the reason that it is there for.
const control = { ok: false }; {
  const report = join(resolve(work), 'control.json');
  await vitest('query', ['run', '--config', join(tools, 'lane.config.mjs'), '--reporter=json', `--outputFile.json=${report}`], { LANE_CONFIG: FORCED ?? 'vitest.config.ts', LANE_CONTROL: '1', LANE_CHECKOUT: root, LANE_OUT: resolve(work), LANE_WORKERS: '1' }, 5);
  const cases = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')).testResults.flatMap((r) => r.assertionResults) : [], has = cases.find(({ title }) => title.startsWith('HAS TO FAIL'));
  control.ok = cases.length === 3 && cases.every((c) => (c === has ? c.status === 'failed' && /expected \[\] to deeply equal/.test(c.failureMessages.join(' ')) : c.status === 'passed'));
  control.cases = cases.map(({ title, status, failureMessages }) => ({ title, status, message: failureMessages?.join('\n').slice(0, 300) })); note(`control: ${control.ok ? 'as it should be' : `WRONG ${JSON.stringify(control.cases)}`}`);
  if (!control.ok) console.log(readFileSync(join(work, 'run-1.log'), 'utf8').slice(-3_000));
}
const results = {}, configs = {};
if (control.ok) {
  const groups = new Map();
  for (const pkg of [...new Set(files.map(packageOf))]) {
    const own = files.filter((file) => packageOf(file) === pkg); let unit = new Set();
    if (!FORCED && existsSync(join(root, 'packages', pkg, 'vitest.unit.config.ts'))) {
      const { text } = await vitest(pkg, ['list', '--filesOnly', '--json', '--config', 'vitest.unit.config.ts'], {}, 3), at = text.indexOf('[');
      try { unit = new Set(JSON.parse(text.slice(at, text.lastIndexOf(']') + 1)).map(({ file }) => file)); } catch { note(`${pkg}: the list of its unit tests could not be read; all of its files run with the usual config`); }
    }
    for (const file of own) { const config = unit.has(join(root, file)) ? 'vitest.unit.config.ts' : 'vitest.config.ts', key = `${pkg} ${config}`; configs[file] = config; groups.set(key, [...(groups.get(key) ?? []), file]); }
  }
  // The long ones of all groups come last: one that never ends on this store takes only its own turn.
  const turns = [...groups].flatMap(([key, list]) => { const short = list.filter((file) => !isLong(file)); return Array.from({ length: Math.ceil(short.length / 10) }, (_, i) => [key, short.slice(i * 10, i * 10 + 10)]); });
  turns.push(...[...groups].flatMap(([key, list]) => list.filter(isLong).map((file) => [key, [file]])).sort((a, b) => times[a[1][0]][0] - times[b[1][0]][0]));
  {
    for (const [key, batch] of turns) {
      const [pkg, config] = key.split(' ');
      if (Date.now() >= END) break;
      const found = batch.length === 1 ? await lane(pkg, config, batch, { workers: 1, minutes: minutesOf(batch[0]) }) : await lane(pkg, config, batch);
      if (batch.length > 1) for (const file of batch) if (!found[file] && Date.now() < END) Object.assign(found, await lane(pkg, config, [file], { workers: 1, minutes: minutesOf(file) }));
      for (const file of batch) results[file] = { first: found[file] ?? null };
    }
  }
  for (const [file, r] of Object.entries(results)) {
    if (!redCases(r.first).length) continue;
    if (Date.now() > END) { r.noTime = true; continue; }
    const pkg = packageOf(file); r.second = (await lane(pkg, configs[file], [file], { workers: 1, minutes: minutesOf(file) }))[file] ?? null;
    if (version === 'new' && redCases(r.second).length) r.oxigraph = (await lane(pkg, configs[file], [file], { store: 'oxigraph', workers: 1, minutes: FILE_MINUTES }))[file] ?? null;
  }
}
const used = {}; for (const line of existsSync(usage) ? readFileSync(usage, 'utf8').split('\n').filter(Boolean) : []) { const u = JSON.parse(line), file = u.file.replace(`${root}/`, ''); used[file] ??= u; }
for (const file of files) {
  const r = results[file] ??= { first: null }, source = existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : '';
  r.config = configs[file]; r.namespaces = used[file]?.namespaces ?? 0; r.makeMs = used[file]?.makeMs ?? 0;
  // The embedded store's own parts: its file, its worker, its package, its snapshot, its write counter.
  r.embedded = /from 'oxigraph'|store\.nq|OxigraphWorkerStore|oxigraph-worker|oxigraph-snapshot|oxigraph-read-only|getWriteGen|getWriteRevision|GraphWriteGenSource/.test(source);
}
// What a stopped test process left behind.
try {
  const names = [...new Set((await (await fetch(`${base}/namespace?describe-each-named-graph=false`, { signal: AbortSignal.timeout(60_000) })).text()).match(/store-results-[0-9a-f-]{36}/g) ?? [])];
  if (process.env.LANE_CLEAN === '1') for (const left of names) await fetch(`${base}/namespace/${left}`, { method: 'DELETE', signal: AbortSignal.timeout(60_000) });
  note(`${names.length} namespaces were left`);
} catch (error) { note(`the server does not answer at the end: ${error.message}`); }
writeFileSync(join(out, 'results.json'), JSON.stringify({ name, version, control, minutes: Math.round((Date.now() - began) / 6_000) / 10, results }));
const ran = Object.values(results).filter(({ first }) => first).length; note(`${ran} of ${files.length} files ran, ${Object.values(results).filter((r) => redCases(r.second).length).length} are red twice`);
process.exitCode = control.ok && ran > 0 ? 0 : 1;
