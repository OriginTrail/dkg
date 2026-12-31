// Read only. Never run code or extract paths from an artifact or the tested SHA.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DAYS, REPOSITORY as repo, isSHA, markdown, observation, positive, review } from '../lib/qa/network-health.mjs';

const apiRoot = `repos/${repo}/`;
const options = { timeout: 20_000, maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] };
const assert = (ok, message) => { if (!ok) throw new Error(message); };

function api(path) {
  return execFileSync('gh', ['api', apiRoot + path], options);
}

function artifact(run, name, file) {
  const list = JSON.parse(api(`actions/runs/${run.id}/artifacts?name=${name}`));
  const [item] = list.artifacts;
  assert(list.total_count === 1 && list.artifacts.length === 1 && item.name === name && item.expired === false
    && positive(item.id) && item.workflow_run?.id === run.id && item.workflow_run.head_sha === run.head_sha
    && positive(item.size_in_bytes) && item.size_in_bytes < options.maxBuffer, `Missing or invalid ${name} on run ${run.id}`);
  const dir = mkdtempSync(join(tmpdir(), 'dkg-network-'));
  try {
    const zip = join(dir, 'artifact.zip');
    writeFileSync(zip, api(`actions/artifacts/${item.id}/zip`));
    return JSON.parse(execFileSync('unzip', ['-p', zip, file], options));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A scheduled week can contain several runs of the same commit. Read its immutable commands once.
const definitions = new Map();
function readDefinitions(sha) {
  if (!definitions.has(sha)) {
    const read = path => JSON.parse(Buffer.from(JSON.parse(api(`contents/${path}?ref=${sha}`)).content, 'base64'));
    definitions.set(sha, { manifest: read('devnet/suites.json'), scripts: read('package.json').scripts });
  }
  return definitions.get(sha);
}

const github = {
  run: id => JSON.parse(api(`actions/runs/${id}`)),
  definitions: readDefinitions,
  previous: () => JSON.parse(api('actions/workflows/nightly-ci.yml/runs?branch=main&event=schedule&per_page=10')).workflow_runs,
  artifact,
};

const correctRepo = run => run.repository?.full_name === repo && run.head_repository?.full_name === repo;

export function networkRun(id, { expected, link, source = github } = {}) {
  assert(positive(id), 'Expected a positive GitHub run ID');
  const run = source.run(id);
  assert(run.id === id && correctRepo(run) && run.event === 'workflow_dispatch' && run.status === 'completed'
    && ['.github/workflows/ci.yml', '.github/workflows/network-tests.yml'].includes(run.path)
    && isSHA(run.head_sha) && (expected === undefined || expected === run.head_sha), 'Wrong network run or candidate SHA');
  if (link) {
    assert(run.head_branch === 'testnet-canary' && run.path === '.github/workflows/ci.yml'
      && Date.parse(run.created_at) >= Date.parse(link.started)
      && (!link.ended || Date.parse(run.created_at) <= Date.parse(link.ended)), 'Wrong canary child');
  }
  const table = source.artifact(run, 'network-tests-table', 'network-tests.json');
  return observation({ run, ...source.definitions(run.head_sha), table, link });
}

function scheduled(parent) {
  return positive(parent.id) && correctRepo(parent) && parent.event === 'schedule' && parent.head_branch === 'main'
    && parent.path === '.github/workflows/nightly-ci.yml' && positive(parent.run_attempt) && isSHA(parent.head_sha);
}

function linkedNight(parent, source, child) {
  assert(scheduled(parent), 'Not a scheduled main dispatcher');
  const link = { parent: parent.id, date: parent.created_at.slice(0, 10), started: parent.created_at,
    attempt: parent.run_attempt, event: parent.event, conclusion: parent.conclusion,
    ended: parent.status === 'completed' ? parent.updated_at : null };
  if (child === undefined) {
    const receipt = source.artifact(parent, 'network-review', 'nightly-child.json');
    assert(receipt.parent === parent.id && receipt.attempt === parent.run_attempt, 'Stale nightly dispatch link');
    child = receipt.child;
  }
  return networkRun(child, { link, source });
}

export function scheduledReview({ parentId, attempt, child, result }, source = github) {
  assert(positive(parentId) && positive(child), 'No nightly dispatcher or child ID');
  const parent = source.run(parentId);
  assert(parent.id === parentId && parent.run_attempt === attempt && parent.status === 'in_progress', 'Stale dispatcher');
  // The reporting job runs before the parent completes. Its dependency is the existing blocking wait job.
  const current = linkedNight({ ...parent, conclusion: result }, source, child);
  const nights = [current];
  let history;
  try {
    // A second dispatcher queued later on this same UTC date also invalidates
    // the date. Keep one extra record to detect ties on the oldest night.
    history = source.previous().filter(run => run.id !== parentId && run.created_at.slice(0, 10) <= current.link.date)
      .sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, DAYS);
  } catch {
    nights.push({ error: 'Cannot load scheduled history', rows: [] });
    return review(nights);
  }
  for (const run of history) {
    try {
      assert(run.status === 'completed' && Date.parse(run.updated_at) >= Date.parse(run.created_at), 'Incomplete dispatcher');
      nights.push(linkedNight(run, source));
    } catch {
      // Keep the gap and show which dispatcher to inspect. Never reach around a gap for an older pass.
      nights.push({ link: { parent: run.id, date: run.created_at.slice(0, 10), attempt: run.run_attempt },
        error: 'Missing or invalid nightly evidence', rows: [] });
    }
  }
  return review(nights);
}

function night(env) {
  const parentId = Number(env.GITHUB_RUN_ID), attempt = Number(env.GITHUB_RUN_ATTEMPT), child = Number(env.CI_RUN_ID);
  assert(env.GITHUB_EVENT_NAME === 'schedule' && env.GITHUB_REPOSITORY === repo, 'Only a scheduled dispatcher can record a night');
  const save = (name, value) => writeFileSync(join(env.RUNNER_TEMP, name), JSON.stringify(value, null, 2) + '\n');
  save('nightly-child.json', { parent: parentId, attempt, child });
  const report = scheduledReview({ parentId, attempt, child, result: env.DISPATCH_RESULT });
  save('network-review.json', report);
  save('network-proposal.json', { commit: report.current.commit, jobs: report.proposal });
  appendFileSync(env.GITHUB_STEP_SUMMARY, markdown(report));
  if (report.verdict !== 'PASS') console.log('::warning::Review the network evidence, including advisory suites.');
}

export function candidate(commit, id, previous, source = github) {
  assert(isSHA(commit), 'Provide the full candidate commit SHA');
  const current = networkRun(id, { expected: commit, source });
  if (previous === undefined) return review([current]);
  const baseline = networkRun(previous, { source });
  assert(baseline.id !== current.id && baseline.createdAt < current.createdAt, 'Comparison requires a different preceding run');
  // A genuine first-attempt failure is useful evidence of recovery. A subset or a rerun is not.
  assert(baseline.comparable, 'Comparison requires a complete first-attempt baseline');
  return review([current, baseline]);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2);
  try {
    if (mode === 'nightly' && !args.length) night(process.env);
    else if (mode === 'candidate' && [2, 3].includes(args.length)) {
      const report = candidate(args[0], Number(args[1]), args[2] === undefined ? undefined : Number(args[2]));
      console.log(markdown(report));
      if (report.verdict !== 'PASS') process.exitCode = 1;
    } else throw new Error('Usage: node scripts/ci/review-network.mjs candidate SHA RUN_ID [PREVIOUS_RUN_ID]');
  } catch (error) {
    // No untrusted artifact text belongs in workflow commands or the step summary.
    const warning = 'INVESTIGATE — missing, invalid or unavailable network evidence. Check the run, commit, permissions and artifacts.';
    if (mode === 'nightly') {
      console.log('::warning::' + warning);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `**${warning}**\n`);
    } else console.error(warning, error.message);
    process.exitCode = 2;
  }
}
