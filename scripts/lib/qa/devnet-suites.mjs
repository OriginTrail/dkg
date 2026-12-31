#!/usr/bin/env node
// The network suites of devnet/suites.json, for scripts/devnet-comprehensive.sh (`list`, `filters`, `exit3`) and for
// .github/workflows/network-tests.yml (`jobs`). Imports nothing outside Node, so both can run it before an install.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const IN_A_ROW = 'all-in-a-row';
export const MAX_TIMES = 10;
// What one run may start: every suite once and the run in a row, with a little room.
export const MAX_JOBS = 100;
// GitHub stops a job after six hours, whatever its own limit says.
const LONGEST_JOB_MINUTES = 355;
// Install, download the build, start the network and save the logs: usually 5 to 10 minutes.
const AROUND_THE_SUITES_MINUTES = 40;
// The same with every step at its limit in the workflow. A job has to end by the limit of a step, which is a failure:
// one that reaches its own limit is cancelled, and that turns a run red although the suite only warns.
const STEP_LIMITS_MINUTES = 120;

/** Every suite in its order: the comprehensive ones, then the extras. */
export function readSuites(file = new URL('../../../devnet/suites.json', import.meta.url)) {
  return suitesFromManifest(JSON.parse(readFileSync(file, 'utf8')));
}

export function suitesFromManifest({ comprehensive, networkExtras }) {
  if (!Array.isArray(comprehensive) || !Array.isArray(networkExtras)) {
    throw new Error('devnet/suites.json of this version has no list of network suites');
  }
  return [
    ...comprehensive.map((suite) => ({ ...suite, extra: false })),
    ...networkExtras.map((suite) => ({ ...suite, extra: true, group: 'extra' })),
  ];
}

const words = (text) => String(text ?? '').split(/[\s,]+/).filter(Boolean);

// What a run can take besides names. `night` takes the same suites as `all`, but only the ones marked `required` decide
// whether the run passes.
const SELECTIONS = {
  none: () => false,
  all: () => true,
  night: () => true,
  comprehensive: ({ extra }) => !extra,
};

function named(suites, ids) {
  const unknown = ids.filter((id) => !suites.some((suite) => suite.id === id));
  if (unknown.length) throw new Error(`unknown suite: ${unknown.join(', ')}. Known: ${suites.map(({ id }) => id).join(', ')}`);
  return suites.filter(({ id }) => ids.includes(id));
}

// SKIP_RFC49 skips with any value, the other switches with 1.
const skipped = ({ skip }, env) => Boolean(skip) && (skip === 'SKIP_RFC49' ? Boolean(env[skip]) : env[skip] === '1');

/** The suites one run of devnet-comprehensive.sh takes. */
export function selectSuites(suites, env) {
  const only = words(env.ONLY_SUITES);
  return (only.length ? named(suites, only) : suites.filter(({ extra }) => !extra))
    .filter((suite) => !skipped(suite, env))
    .filter(({ group }) => env.SOAK_ONLY !== '1' || group === 'soak');
}

/** The switches that leave suites out in this environment, as NAME=value: a run with one of them is a partial one. */
export function activeFilters(suites, env) {
  const set = suites.filter((suite) => skipped(suite, env)).map(({ skip }) => `${skip}=${env[skip]}`);
  return [...new Set(set), ...(env.SOAK_ONLY === '1' ? ['SOAK_ONLY=1'] : [])];
}

/** The file that has to exist for a suite, from the repository's root. */
export const suiteFile = (suite) => suite.script ?? `devnet/${suite.id}/${needsNetwork(suite) ? 'vitest.config.ts' : 'package.json'}`;

/** The recovery harnesses start their own nodes and need no devnet. */
export const needsNetwork = ({ network }) => network !== 'none';

/** The script of package.json that starts an extra without a script of its own. */
export const rootScript = (suite) => suite.pnpm ?? `test:devnet:${suite.id}`;

// One word of a command line that bash reads again: quoted when bash would split or expand it.
const shellWord = (text) => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`);

/** The shell command of a suite, with every ${NAME} filled in from `values`. */
export function suiteCommand(suite, values) {
  const fill = (text) => text.replace(/\$\{(\w+)\}/g, (_, name) => {
    if (values[name] === undefined) throw new Error(`${suite.id} needs ${name}`);
    return values[name];
  });
  const env = Object.entries(suite.env ?? {}).map(([name, value]) => `${name}=${fill(value)}`);
  const command = suite.script
    ? [...(suite.extra && suite.script.endsWith('.mjs') ? ['node'] : []), fill(`\${REPO_ROOT}/${suite.script}`)] : ['pnpm', rootScript(suite)];
  return [...(env.length ? ['env', ...env] : []), ...command, ...(suite.args ?? []).map(fill)].map(shellWord).join(' ');
}

// What `minutes` stands for in the soaks; the settings can make them longer.
const SOAK_DEFAULTS = { SOAK_LIBP2P_CYCLES: 5, SOAK_SWM_CYCLES: 10, SOAK_RS_SECONDS: 1800 };

/** After how many seconds devnet-comprehensive.sh stops a suite: three times its usual time, and never under ten minutes. */
export function suiteLimit(suite, env = {}) {
  const settings = JSON.stringify([suite.args ?? [], suite.env ?? {}]);
  const longer = Object.entries(SOAK_DEFAULTS).filter(([name]) => settings.includes(`\${${name}}`)).map(([name, usual]) => Number(env[name]) / usual || 1);
  // The soak of shared memory waits this long at its end; five minutes are in its `minutes`.
  const settle = settings.includes('${SOAK_SWM_CYCLES}') ? Math.max(0, Number(env.SOAK_SWM_SETTLE_S || 300) - 300) : 0;
  return Math.ceil(Math.max(10, 3 * suite.minutes * Math.max(1, ...longer)) * 60) + settle;
}

/** What can run one after the other on the same network: the comprehensive suites, then the extras marked for it. */
export const suitesInARow = (suites) => suites.filter(({ extra, inARow }) => !extra || inARow);

/** The newest release tag below `version`: what DEVNET_VERSION_LAYOUT calls `prev`. */
export function previousRelease(tags, version) {
  const parts = (text) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text)?.slice(1).map(Number);
  const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const current = parts(version.replace(/[-+].*$/, ''));
  const older = tags.filter((tag) => parts(tag) && compare(parts(tag), current) < 0).sort((a, b) => compare(parts(a), parts(b)));
  if (!older.length) throw new Error(`no release tag below ${version}`);
  return older.at(-1);
}

const minutesOf = (suites) => suites.reduce((sum, { minutes }) => sum + minutes, 0);

function job(name, suites, copy, selection) {
  const minutes = minutesOf(suites);
  const limit = Math.min(15 + 2 * minutes, LONGEST_JOB_MINUTES - AROUND_THE_SUITES_MINUTES);
  return {
    name: copy ? `${name}-${copy}` : name, suites: suites.map(({ id }) => id), minutes, limit,
    // For the step that runs the suites: their runner stops them at the limit and may need three minutes for it.
    step: limit + 5, timeout: Math.min(limit + STEP_LIMITS_MINUTES, LONGEST_JOB_MINUTES),
    // What the network starts with on top of the workflow's settings; the suites that share it take the first one's.
    network: suites[0].network ?? {},
    advisory: selection === 'night' && !suites.some(({ required }) => required),
  };
}

/**
 * The jobs of one workflow run: the ones with a `required` suite first, because the nightly waits for their verdict, then
 * the longest, so that a long one never starts last. Every suite gets a network of
 * its own; a suite with `after` shares the network of the suite it names and brings that one along when asked for alone.
 */
export function planJobs(suites, { selection = 'all', times = 1, inARow = false } = {}) {
  const count = Number(times);
  if (!Number.isInteger(count) || count < 1 || count > MAX_TIMES) throw new Error(`times must be a whole number from 1 to ${MAX_TIMES}`);
  const asked = words(selection);
  const all = asked.length === 1 && Object.hasOwn(SELECTIONS, asked[0]) ? asked[0] : '';
  const wanted = all ? suites.filter(SELECTIONS[all]) : named(suites, asked);
  const networks = new Map();
  for (const suite of wanted) {
    const first = suite.after ?? suite.id;
    networks.set(first, [...(networks.get(first) ?? []), suite.id]);
  }
  const jobs = [];
  for (const [first, ids] of networks) {
    const together = named(suites, [first, ...ids]);
    for (let copy = 1; copy <= count; copy++) jobs.push(job(first, together, count > 1 ? copy : 0, all));
  }
  if (inARow) jobs.push(job(IN_A_ROW, suitesInARow(suites), 0, all));
  if (!jobs.length) throw new Error('no suite selected');
  if (jobs.length > MAX_JOBS) throw new Error(`this would start ${jobs.length} networks, at most ${MAX_JOBS} are allowed: name fewer suites or repeat them less often`);
  const required = new Set(suites.filter((suite) => suite.required).map(({ id }) => id));
  const rank = (one) => one.name !== IN_A_ROW && one.suites.some((id) => required.has(id)) ? 0 : 1;
  return jobs.sort((a, b) => rank(a) - rank(b) || b.minutes - a.minutes);
}

function main([command]) {
  const { env } = process;
  const suites = readSuites();
  if (command === 'list') {
    for (const suite of selectSuites(suites, env)) {
      console.log([suite.id, suite.group, suiteFile(suite), suiteCommand(suite, env), suiteLimit(suite, env), suite.needs ?? ''].join('\t'));
    }
  } else if (command === 'filters') {
    console.log(activeFilters(suites, env).join(','));
  } else if (command === 'jobs') {
    console.log(JSON.stringify(planJobs(suites, { selection: env.SUITES, times: env.TIMES, inARow: env.IN_A_ROW === 'true' })));
  } else if (command === 'extras-in-a-row') {
    console.log(suitesInARow(suites).filter(({ extra }) => extra).map(({ id }) => id).join(' '));
  } else if (command === 'previous-release') {
    const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
    console.log(previousRelease(words(readFileSync(0, 'utf8')), version));
  } else if (command === 'exit3') {
    console.log(suites.filter(({ exit3 }) => exit3 === 'SKIPPED').map(({ id }) => id).join(' '));
  } else throw new Error('usage: devnet-suites.mjs list|filters|jobs|exit3|extras-in-a-row|previous-release');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
