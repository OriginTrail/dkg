// The results of the workflow "Network tests": one file per job, and the table of the whole run.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

/** The store of every node, from the configuration it was started with: { node1: 'oxigraph-server', … }. */
export function nodeStores(devnetDir) {
  if (!existsSync(devnetDir)) return {};
  return Object.fromEntries(readdirSync(devnetDir)
    .map((name) => /^node(\d+)$/.exec(name)).filter(Boolean)
    .sort((a, b) => a[1] - b[1])
    .map(([name]) => [name, readJson(join(devnetDir, name, 'config.json'))?.store?.backend ?? 'unknown']));
}

/** What is wrong with the stores of a six-node network, or null. Nodes 3 and 4 fall back to Oxigraph when Docker is late. */
export function storeProblem(stores) {
  const wrong = ['node3', 'node4'].filter((node) => stores[node] !== 'blazegraph');
  return wrong.length ? `no Blazegraph on ${wrong.map((node) => `${node} (${stores[node] ?? 'no such node'})`).join(' and ')}` : null;
}

/** The result file of one job. `reportDirs` hold the REPORT.json files that devnet-comprehensive.sh wrote. */
export function jobResult({ name, suites, reportDirs, stores, commit, version, attempt, problem }) {
  const seen = new Map(reportDirs.flatMap((dir) => readJson(join(dir, 'REPORT.json'))?.suites ?? []).map((suite) => [suite.id, suite]));
  return {
    name, commit, version, attempt, stores, problem: problem || storeProblem(stores),
    suites: suites.map((id) => ({ id, result: seen.get(id)?.result ?? 'NOT_RUN', seconds: seen.get(id)?.elapsedSeconds ?? 0 })),
  };
}

const WORDS = {
  CANCELLED: 'stopped (time limit)', RUNNING: 'stopped (time limit)', PENDING: 'not run', NOT_RUN: 'not run',
  MISSING: 'suite file missing', NO_RESULT: 'no result from the job',
};
const inWords = (result) => WORDS[result] ?? result.replace(/^FAIL:3$/, 'FAIL (skipped itself, exit 3)').replace(/^FAIL:(\d+)$/, 'FAIL (exit $1)');

/** "1-2 oxigraph-server, 3-4 blazegraph, 5-6 sparql-http" */
export function storesInWords(stores) {
  const groups = [];
  for (const [node, store] of Object.entries(stores ?? {})) {
    const n = Number(node.slice(4)), last = groups.at(-1);
    if (last?.store === store && last.to === n - 1) last.to = n;
    else groups.push({ store, from: n, to: n });
  }
  return groups.map(({ store, from, to }) => `${from === to ? from : `${from}-${to}`} ${store}`).join(', ') || 'unknown';
}

/**
 * The whole run. `jobs` is the plan, so a job without a result file still has its rows. A run passes when every suite
 * of the plan passed, on the planned commit, on a network with the right stores, and GitHub says that all jobs ended well
 * (`networkResult`). A file alone is not enough: a job that runs again and is cancelled leaves the file of its earlier attempt.
 */
export function summarizeRun(jobs, results, commit, networkResult) {
  const rows = jobs.flatMap((job) => {
    const got = results.find(({ name }) => name === job.name);
    const problem = !got ? 'no result from the job' : got.commit !== commit ? `tested another commit, ${got.commit}` : got.problem;
    return job.suites.map((id) => {
      const suite = got?.suites.find((candidate) => candidate.id === id);
      const result = suite?.result ?? 'NO_RESULT';
      return { job: job.name, id, result, seconds: suite?.seconds ?? 0, passed: result === 'PASS' && !problem, problem,
        version: got?.version ?? null, commit: got?.commit ?? null, stores: got?.stores ?? null, attempt: got?.attempt ?? null };
    });
  });
  return { commit, networkResult, passed: networkResult === 'success' && rows.length > 0 && rows.every((row) => row.passed), rows };
}

const cell = (text) => String(text).replaceAll('|', '\\|').replaceAll('\n', ' ');

export function runTable({ commit, networkResult, passed, rows }, { title = 'Network tests' } = {}) {
  const failed = rows.filter((row) => !row.passed);
  const outcome = passed ? 'all passed' : failed.length ? `${failed.length} of ${rows.length} did not pass` : 'not passed';
  const lines = [`## ${title}: ${outcome}`, '', `Commit \`${commit}\``, '',
    ...(networkResult === 'success' ? [] : [`**The jobs of this run ended as "${networkResult}".** A row can show an earlier attempt of a job that did not finish this time.`, '']),
    '| Suite | Network | Result | Minutes | Version | Store of each node |', '|---|---|---|---:|---|---|'];
  for (const row of rows) {
    const result = [row.passed ? 'PASS' : `**${inWords(row.result)}**`, row.problem, row.attempt > 1 ? `attempt ${row.attempt}` : null].filter(Boolean).join('; ');
    const version = row.commit ? `${row.version} (${row.commit.slice(0, 10)})` : 'unknown';
    lines.push(`| ${[row.id, row.job, result, (row.seconds / 60).toFixed(1), version, storesInWords(row.stores)].map(cell).join(' | ')} |`);
  }
  // A suite that ran more than once: how often it passed tells a flake from a defect.
  const repeated = [...Map.groupBy(rows, ({ id }) => id)].filter(([, runs]) => runs.length > 1);
  if (repeated.length) {
    lines.push('', '| Suite that ran more than once | Passed |', '|---|---|',
      ...repeated.map(([id, runs]) => `| ${cell(id)} | ${runs.filter((run) => run.passed).length} of ${runs.length} |`));
  }
  return `${lines.join('\n')}\n`;
}
