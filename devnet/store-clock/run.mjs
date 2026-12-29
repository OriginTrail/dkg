// run.mjs JOB OUT WORK: from the root of a built checkout, runs the two cases of watch-plugin.mjs again and again, each time in a new process. JOB is JSON: { name, version, mode, store, delay, runs, whole }.
// `whole` runs the complete test file instead, as the Blazegraph check does. Writes OUT/results.json and OUT/watch.jsonl; the exit code is 1 only when no run gave a result.
import { spawn } from 'node:child_process';
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FILE, TITLE } from './watch-plugin.mjs';
const [text, out, work] = process.argv.slice(2), job = JSON.parse(text), root = process.cwd(), tools = dirname(fileURLToPath(import.meta.url)), cwd = join(root, 'packages/agent'), began = Date.now();
for (const dir of [out, work]) mkdirSync(dir, { recursive: true });
const END = began + 100 * 60_000, vitest = join(dirname(createRequire(join(cwd, 'package.json')).resolve('vitest/package.json')), 'vitest.mjs'), results = [];
const note = (line) => console.log(`${String(Math.round((Date.now() - began) / 1000)).padStart(5)} s  ${line}`);
for (let run = 1; run <= job.runs && Date.now() < END; run += 1) {
  const report = join(resolve(work), `report-${run}.json`), log = join(resolve(work), `run-${run}.log`), from = Date.now(); let late = false;
  const env = { ...process.env, LANE_CONFIG: 'vitest.unit.config.ts', LANE_CHECKOUT: root, LANE_STORE: job.store, LANE_WORKERS: '1', LANE_OUT: resolve(work), WATCH_MODE: job.mode, WATCH_RUN: String(run), WATCH_DELAY_MS: job.delay ? String(job.delay) : '', WATCH_STUCK_MS: job.mode === 'real' ? '150000' : '40000' };
  await new Promise((done) => {
    const child = spawn(process.execPath, [vitest, 'run', FILE.split('/').slice(2).join('/'), ...(job.whole ? [] : ['-t', TITLE]), '--config', join(tools, 'clock.config.mjs'), '--reporter=json', `--outputFile.json=${report}`], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    const file = createWriteStream(log); child.stdout.pipe(file, { end: false }); child.stderr.pipe(file, { end: false });
    const stop = (signal) => { try { process.kill(-child.pid, signal); } catch { /* it has ended */ } };
    const timer = setTimeout(() => { late = true; stop('SIGTERM'); setTimeout(() => stop('SIGKILL'), 10_000).unref(); }, (job.whole ? 45 : 16) * 60_000);
    child.on('close', () => { clearTimeout(timer); file.end(); done(); });
  });
  const all = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')).testResults.flatMap((one) => one.assertionResults).filter(({ status }) => status === 'passed' || status === 'failed') : [];
  const own = all.filter(({ title }) => title.includes(TITLE)).map(({ title, status, duration, failureMessages }) => ({ title: title.split('reconnect, ')[1], status, ms: Math.round(duration ?? 0), ...(status === 'failed' ? { message: (failureMessages ?? []).join('\n').slice(0, 1_500) } : {}) }));
  const others = all.filter(({ title, status }) => !title.includes(TITLE) && status === 'failed').map(({ title, failureMessages }) => ({ title, message: (failureMessages ?? []).join('\n').split('\n')[0].slice(0, 200) }));
  results.push({ run, late, seconds: Math.round((Date.now() - from) / 1000), cases: own, others, ran: all.length });
  note(`run ${run}: ${own.map(({ title, status, ms }) => `${title}: ${status}, ${ms} ms`).join('; ') || 'no result'}${late ? ', stopped by its limit' : ''}${job.whole ? `, ${others.length} other cases red` : ''}`);
  if (own.length < 2) console.log(readFileSync(log, 'utf8').split('\n').slice(-25).join('\n').slice(0, 4_000));
}
if (existsSync(join(work, 'watch.jsonl'))) copyFileSync(join(work, 'watch.jsonl'), join(out, 'watch.jsonl'));
const usage = existsSync(join(work, 'usage.jsonl')) ? readFileSync(join(work, 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).namespaces) : [];
writeFileSync(join(out, 'results.json'), JSON.stringify({ job, usage, results }));
if (!results.some(({ cases }) => cases.length === 2) || (job.store === 'blazegraph' && !usage.some((count) => count > 0))) { console.error('no run gave a result, or none of them used Blazegraph'); process.exitCode = 1; }
