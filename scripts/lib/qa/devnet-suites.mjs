#!/usr/bin/env node
// The network suites of devnet/suites.json, for scripts/devnet-comprehensive.sh (`list`) and for
// .github/workflows/network-tests.yml (`jobs`). Imports nothing outside Node, so both can run it before an install.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const IN_A_ROW = 'all-in-a-row';
export const MAX_TIMES = 10;
// All suites three times, and all in a row.
export const MAX_JOBS = 60;
// GitHub stops a job after six hours, whatever its own limit says.
const LONGEST_JOB_MINUTES = 355;
// Install, download the build, start the network and save the logs.
const AROUND_THE_SUITES_MINUTES = 40;

/** Every suite in its order: the comprehensive ones, then the extras. */
export function readSuites(file = new URL('../../../devnet/suites.json', import.meta.url)) {
  const { comprehensive, networkExtras } = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(comprehensive) || !Array.isArray(networkExtras)) {
    throw new Error('devnet/suites.json of this version has no list of network suites');
  }
  return [
    ...comprehensive.map((suite) => ({ ...suite, extra: false })),
    ...networkExtras.map((suite) => ({ ...suite, extra: true, group: 'extra' })),
  ];
}

const words = (text) => String(text ?? '').split(/[\s,]+/).filter(Boolean);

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

/** The file that has to exist for a suite, from the repository's root. */
export const suiteFile = (suite) => suite.extra ? `devnet/${suite.id}/vitest.config.ts` : suite.script;

/** The shell command of a suite, with every ${NAME} filled in from `values`. */
export function suiteCommand(suite, values) {
  if (suite.extra) return `pnpm test:devnet:${suite.id}`;
  const fill = (text) => text.replace(/\$\{(\w+)\}/g, (_, name) => {
    if (values[name] === undefined) throw new Error(`${suite.id} needs ${name}`);
    return values[name];
  });
  const env = Object.entries(suite.env ?? {}).map(([name, value]) => `${name}=${fill(value)}`);
  return [...(env.length ? ['env', ...env] : []), fill(`\${REPO_ROOT}/${suite.script}`), ...(suite.args ?? []).map(fill)].join(' ');
}

const minutesOf = (suites) => suites.reduce((sum, { minutes }) => sum + minutes, 0);

function job(name, suites, copy) {
  const minutes = minutesOf(suites);
  const limit = Math.min(15 + 2 * minutes, LONGEST_JOB_MINUTES - AROUND_THE_SUITES_MINUTES);
  return { name: copy ? `${name}-${copy}` : name, suites: suites.map(({ id }) => id), minutes, limit, timeout: limit + AROUND_THE_SUITES_MINUTES };
}

/**
 * The jobs of one workflow run, longest first, so that a long one never starts last. Every suite gets a network of
 * its own; a suite with `after` shares the network of the suite it names and brings that one along when asked for alone.
 */
export function planJobs(suites, { selection = 'all', times = 1, inARow = false } = {}) {
  const count = Number(times);
  if (!Number.isInteger(count) || count < 1 || count > MAX_TIMES) throw new Error(`times must be a whole number from 1 to ${MAX_TIMES}`);
  const asked = words(selection);
  const wanted = asked.length === 1 && asked[0] === 'none' ? []
    : asked.length === 1 && asked[0] === 'all' ? suites
      : named(suites, asked);
  const networks = new Map();
  for (const suite of wanted) {
    const first = suite.after ?? suite.id;
    networks.set(first, [...(networks.get(first) ?? []), suite.id]);
  }
  const jobs = [];
  for (const [first, ids] of networks) {
    const together = named(suites, [first, ...ids]);
    for (let copy = 1; copy <= count; copy++) jobs.push(job(first, together, count > 1 ? copy : 0));
  }
  if (inARow) jobs.push(job(IN_A_ROW, suites, 0));
  if (!jobs.length) throw new Error('no suite selected');
  if (jobs.length > MAX_JOBS) throw new Error(`this would start ${jobs.length} networks, at most ${MAX_JOBS} are allowed: name fewer suites or repeat them less often`);
  return jobs.sort((a, b) => b.minutes - a.minutes);
}

function main([command]) {
  const { env } = process;
  const suites = readSuites();
  if (command === 'list') {
    for (const suite of selectSuites(suites, env)) {
      console.log([suite.id, suite.group, suiteFile(suite), suiteCommand(suite, env)].join('\t'));
    }
  } else if (command === 'jobs') {
    console.log(JSON.stringify(planJobs(suites, { selection: env.SUITES, times: env.TIMES, inARow: env.IN_A_ROW === 'true' })));
  } else throw new Error('usage: devnet-suites.mjs list|jobs');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
