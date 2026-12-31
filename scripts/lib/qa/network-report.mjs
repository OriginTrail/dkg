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

const expectedStores = {
  node1: 'oxigraph-server', node2: 'oxigraph-server', node3: 'blazegraph',
  node4: 'blazegraph', node5: 'sparql-http', node6: 'sparql-http',
};

/** A full campaign needs all six expected stores, even when a job allows a fallback. */
export function fullStoreLayout(stores) {
  // Stress suites can also create temporary nodes (for example node7 on Dec 30).
  return Object.entries(expectedStores).every(([node, backend]) => stores?.[node] === backend);
}

/** What is wrong with the stores of a six-node network, or null. Nodes 3 and 4 fall back to Oxigraph when Docker is late. */
export function storeProblem(stores) {
  const wrong = Object.keys(expectedStores).filter(node =>
    expectedStores[node] === 'blazegraph' && stores[node] !== expectedStores[node]);
  return wrong.length ? `no Blazegraph on ${wrong.map((node) => `${node} (${stores[node] ?? 'no such node'})`).join(' and ')}` : null;
}

/** The result file of one job. `reportDirs` hold the REPORT.json files that devnet-comprehensive.sh wrote. */
export function jobResult({ name, suites, network, reportDirs, stores, commit, version, attempt, problem }) {
  const alone = network === 'none';
  const seen = new Map(reportDirs.flatMap((dir) => readJson(join(dir, 'REPORT.json'))?.suites ?? []).map((suite) => [suite.id, suite]));
  return {
    name, commit, version, attempt, stores: alone ? 'no devnet' : stores, problem: problem || (alone ? null : storeProblem(stores)),
    suites: suites.map((id) => {
      const { result = 'NOT_RUN', elapsedSeconds: seconds = 0, note = '', notRun = 0 } = seen.get(id) ?? {};
      return { id, result, seconds, note, notRun };
    }),
  };
}

/** Decode the raw suite result once for display and review. Only a numeric exit can match a known fault. */
export function decodeResult(result) {
  switch (result) {
    case 'PASS': return { kind: 'pass', label: 'PASS' };
    case 'CANCELLED':
    case 'RUNNING': return { kind: 'interrupted', label: 'stopped (time limit)' };
    case 'PENDING':
    case 'NOT_RUN': return { kind: 'missing', label: 'not run' };
    case 'MISSING': return { kind: 'missing', label: 'suite file missing' };
    case 'NO_RESULT': return { kind: 'missing', label: 'no result from the job' };
    case 'SKIPPED': return { kind: 'skipped', label: 'SKIPPED (could not test anything)' };
    case 'FAIL:NODE_DOWN': return { kind: 'fail', label: 'FAIL (left a node down)' };
  }
  const exit = typeof result === 'string' && /^FAIL:([1-9]\d*)$/.exec(result)?.[1];
  return exit ? { kind: 'fail', label: `FAIL (exit ${exit})`, exit } : { kind: 'invalid', label: typeof result === 'string' ? result : 'invalid result' };
}

/** "1-2 oxigraph-server, 3-4 blazegraph, 5-6 sparql-http" */
export function storesInWords(stores) {
  if (typeof stores === 'string') return stores;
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
 * Jobs that the plan calls advisory are in the table but do not decide, and GitHub counts them as ended well whatever
 * happened (`continue-on-error`): their rows are the only place that says so. A run with nothing else in it does not pass.
 * GitHub cancels a job that reaches its own time limit, and `continue-on-error` doesn't cover that: the result of all is
 * "cancelled" then, even if the job only warns. The limits of the steps end first, so it should not happen. If it does, the
 * jobs that decide still do, as long as each left its result in this very `attempt`.
 * `suites`: the list, for the faults that are already known. Such a note explains a failure and never excuses it.
 */
export function summarizeRun(jobs, results, commit, networkResult, suites = [], attempt = 1) {
  const rows = jobs.flatMap((job) => {
    const got = results.find(({ name }) => name === job.name);
    const problem = !got ? 'no result from the job' : got.commit !== commit ? `tested another commit, ${got.commit}` : got.problem;
    return job.suites.map((id) => {
      const suite = got?.suites.find((candidate) => candidate.id === id);
      const result = suite?.result ?? 'NO_RESULT';
      return { job: job.name, id, advisory: Boolean(job.advisory), result, seconds: suite?.seconds ?? 0, passed: decodeResult(result).kind === 'pass' && !problem, problem,
        note: suite?.note ?? '', notRun: suite?.notRun ?? 0,
        known: suites.find((candidate) => candidate.id === id)?.known ?? null,
        version: got?.version ?? null, commit: got?.commit ?? null, stores: got?.stores ?? null, attempt: got?.attempt ?? null };
    });
  });
  const deciding = rows.filter((row) => !row.advisory);
  const onlyAdvisoryCancelled = networkResult === 'cancelled' && rows.some((row) => row.advisory && !row.passed)
    && deciding.every((row) => row.attempt === attempt);
  // Older tables could not distinguish a missed promotion overlap from an assertion failure.
  return { commit, networkResult, tracksPromotionOverlap: true,
    passed: (networkResult === 'success' || onlyAdvisoryCancelled) && deciding.length > 0 && deciding.every((row) => row.passed), rows };
}

// Only a suite that ran and failed can have met its known fault. One that left no result, or had the wrong network, did not.
// Even then another check may have failed: only its log says which.
const mayBeKnown = (row) => Boolean(row.known) && !row.problem && Boolean(decodeResult(row.result).exit);
const knownInWords = ({ known: { what, issue } }) => `known fault, ${issue ? `#${issue}` : 'no issue yet'}: ${what}`;

const cell = (text) => String(text).replaceAll('|', '\\|').replaceAll('\n', ' ');

export function runTable({ commit, networkResult, passed, rows }, { title = 'Network tests' } = {}) {
  const failed = rows.filter((row) => !row.passed);
  const known = failed.filter(mayBeKnown).length;
  const details = [passed ? 'none of them required' : null, known ? `${known} of them maybe for a known fault` : null].filter(Boolean).map((text) => `, ${text}`).join('');
  const outcome = failed.length ? `${failed.length} of ${rows.length} did not pass${details}` : passed ? 'all passed' : 'not passed';
  const lines = [`## ${title}: ${outcome}`, '', `Commit \`${commit}\``, '',
    ...(networkResult === 'success' ? [] : [`**The jobs of this run ended as "${networkResult}".** A row can show an earlier attempt of a job that did not finish this time.`, '']),
    '| Suite | Network | Result | Minutes | Version | Store of each node |', '|---|---|---|---:|---|---|'];
  for (const row of rows) {
    // A pass with parts that could not run is no full pass.
    const notRun = row.notRun ? `**${row.notRun} ${row.notRun === 1 ? 'line says' : 'lines say'} NOT RUN**` : null;
    const result = [row.passed ? 'PASS' : `**${decodeResult(row.result).label}**`, notRun, row.note, row.problem, row.attempt > 1 ? `attempt ${row.attempt}` : null,
      row.advisory && !row.passed ? 'only a warning' : null, mayBeKnown(row) ? `may be the ${knownInWords(row)}` : null].filter(Boolean).join('; ');
    const version = row.commit ? `${row.version} (${row.commit.slice(0, 10)})` : 'unknown';
    lines.push(`| ${[row.id, row.job, result, (row.seconds / 60).toFixed(1), version, storesInWords(row.stores)].map(cell).join(' | ')} |`);
  }
  // Passed every time: the fault is corrected, or the suite no longer meets it.
  const over = [...Map.groupBy(rows.filter((row) => row.known), ({ id }) => id)].filter(([, runs]) => runs.every((run) => run.passed));
  if (over.length) {
    lines.push('', '**These passed although a known fault is noted for them. The note `known` in `devnet/suites.json` can go:**', '',
      ...over.map(([id, [row]]) => `- ${id}: ${knownInWords(row)}`));
  }
  // A suite that ran more than once: how often it passed tells a flake from a defect.
  const repeated = [...Map.groupBy(rows, ({ id }) => id)].filter(([, runs]) => runs.length > 1);
  if (repeated.length) {
    lines.push('', '| Suite that ran more than once | Passed |', '|---|---|',
      ...repeated.map(([id, runs]) => `| ${cell(id)} | ${runs.filter((run) => run.passed).length} of ${runs.length} |`));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * What stands on the page of the run: one line for the suites that decide and one for those that only warn. Not a line
 * for each suite, because GitHub shows ten errors and ten warnings of a step and drops the others.
 */
export function annotations({ rows }) {
  const failed = rows.filter((row) => !row.passed);
  return [['error', failed.filter((row) => !row.advisory)], ['warning', failed.filter((row) => row.advisory)]]
    .filter(([, those]) => those.length)
    .map(([kind, those]) => `::${kind} title=${those.length} of ${rows.length} did not pass::${[...new Set(those.map(({ id }) => id))].join(', ')}. The table says why.`);
}
