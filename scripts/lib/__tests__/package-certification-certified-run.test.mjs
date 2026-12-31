import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { certifiedPackages, fetchCertifiedPackages, githubTagProblems } from '../package-certification/certified-run.mjs';
import { fixture } from './package-certification-fixture.mjs';

const COMMIT = 'a'.repeat(40), OTHER = 'b'.repeat(40), REPOSITORY = 'OriginTrail/dkg';
const run = (id, extra = {}) => ({
  id, run_attempt: 1, event: 'workflow_dispatch', head_sha: COMMIT, status: 'completed', conclusion: 'success',
  head_repository: { full_name: REPOSITORY }, html_url: `https://github.com/${REPOSITORY}/actions/runs/${id}`, ...extra,
});
const nameOf = ({ id, run_attempt: attempt }, commit = COMMIT) => `installed-packages-${commit}-${id}-${attempt}`;
// GitHub's API over these runs, whose artifacts are `artifacts[id]`, or the one
// each run uploads. Like the API, it takes the artifact name as a filter.
function github(runs, { artifacts = {}, calls = [] } = {}) {
  return (endpoint, fields) => {
    calls.push([endpoint, fields]);
    if (endpoint === 'actions/workflows/package-certification.yml/runs') return { workflow_runs: runs };
    const id = Number(/^actions\/runs\/(\d+)\/artifacts$/.exec(endpoint)?.[1]);
    const found = artifacts[id] ?? [{ name: nameOf(runs.find(item => item.id === id)), expired: false }];
    return { artifacts: found.filter(artifact => artifact.name === fields.name) };
  };
}
const find = (runs, extra = {}, options = {}) => certifiedPackages({ commit: COMMIT, github: github(runs, options), ...extra });

test('the packages of a commit are those of the one certification run of it that passed', () => {
  const calls = [];
  assert.deepEqual(find([run(7)], {}, { calls }), { runId: '7', url: `https://github.com/${REPOSITORY}/actions/runs/7`, name: `installed-packages-${COMMIT}-7-1` });
  assert.deepEqual(calls, [
    ['actions/workflows/package-certification.yml/runs', { head_sha: COMMIT, per_page: 100 }],
    ['actions/runs/7/artifacts', { name: `installed-packages-${COMMIT}-7-1` }],
  ]);
  // A push to main certifies its commit too, and a second attempt uploads its own packages.
  assert.equal(find([run(7, { event: 'push', run_attempt: 2 })]).name, `installed-packages-${COMMIT}-7-2`);
  // Runs that failed or are still going do not count beside it.
  assert.equal(find([run(9, { status: 'in_progress', conclusion: null }), run(8, { conclusion: 'failure' }), run(7)]).runId, '7');
});

test('a run from a fork, of a pull request or with a workflow file of another commit does not count', () => {
  for (const foreign of [{ head_repository: { full_name: 'someone/dkg' } }, { head_repository: null }, { event: 'pull_request' }, { event: 'pull_request_target' }, { head_sha: OTHER }]) {
    assert.throws(() => find([run(7, foreign)]), new RegExp(`^AssertionError.*: No certification run of ${COMMIT}\\. Start one, and continue once it has passed: gh workflow run package-certification\\.yml --repo ${REPOSITORY} .*candidate=${COMMIT}`), JSON.stringify(foreign));
  }
  // A run of this commit that was asked to certify another one. The name is
  // compared here too, not only by GitHub's filter.
  const other = { name: nameOf(run(7), OTHER), expired: false };
  const unfiltered = endpoint => (endpoint.endsWith('/artifacts') ? { artifacts: [other] } : { workflow_runs: [run(7)] });
  for (const api of [github([run(7)], { artifacts: { 7: [other] } }), unfiltered]) assert.throws(() => find([], { github: api }), /No certification run of a+ has passed/);
});

test('without one set of kept packages the error says what to do', () => {
  assert.throws(() => find([]), /No certification run of a+\. Start one/);
  assert.throws(() => find([run(8, { status: 'in_progress', conclusion: null }), run(7, { conclusion: 'failure' })]),
    /No certification run of a+ has passed: \S+\/runs\/8 \(in_progress\), \S+\/runs\/7 \(failure\)\. Continue once one has, or start another: gh workflow run/);
  assert.throws(() => find([run(7)], {}, { artifacts: { 7: [{ name: nameOf(run(7)), expired: true }] } }),
    /GitHub no longer keeps the packages of \S+\/runs\/7 \(success\)\. Certify the commit again: gh workflow run/);
});

test('two certified sets of one commit are never picked between: a run ID names one', () => {
  const runs = [run(8), run(7)];
  assert.throws(() => find(runs), /2 certification runs hold packages of a+, and their bytes differ: \S+\/runs\/8 \(success\), \S+\/runs\/7 \(success\)\. Name the one/);
  assert.equal(find(runs, { runId: '7' }).runId, '7');
  assert.throws(() => find(runs, { runId: '6' }), /Run 6 is no certification run of a+/);
  // The set GitHub no longer keeps leaves one.
  assert.equal(find(runs, {}, { artifacts: { 7: [{ name: nameOf(run(7)), expired: true }] } }).runId, '8');
});

test('only a full commit and a numeric run ID are looked up', () => {
  const calls = [];
  for (const commit of [undefined, '', 'aaaaaaaa', 'main', `${COMMIT}\n`]) assert.throws(() => find([run(7)], { commit }, { calls }), /full release commit required/);
  for (const runId of ['', '0', '07', '7/attempts/1', '--repo', true]) assert.throws(() => find([run(7)], { runId }, { calls }), /named by its numeric ID/);
  assert.deepEqual(calls, []);
});

test('the packages are downloaded once, into a new directory', t => {
  const f = fixture(t), output = path.join(f.root, 'certified'), downloads = [];
  const download = (id, name, directory) => {
    downloads.push([id, name]);
    fs.cpSync(f.bundle, path.join(directory, 'package-set'), { recursive: true });
    fs.cpSync(f.attempt, path.join(directory, 'package-attempt'), { recursive: true });
  };
  // A download that fails halfway leaves nothing behind.
  const broken = (id, name, directory) => { fs.writeFileSync(path.join(directory, 'part'), ''); throw new Error('gh failed'); };
  assert.throws(() => fetchCertifiedPackages({ commit: COMMIT, output, github: github([run(7)]), download: broken }), /gh failed/);
  assert.ok(!fs.existsSync(output));
  const fetched = fetchCertifiedPackages({ commit: COMMIT, output, github: github([run(7)]), download });
  assert.deepEqual(downloads, [['7', `installed-packages-${COMMIT}-7-1`]]);
  assert.deepEqual([fetched.bundle, fetched.receiptFile, fetched.packageSetDigest], [path.join(output, 'package-set'), path.join(output, 'package-attempt/receipt.json'), f.manifest.packageSetDigest]);
  assert.throws(() => fetchCertifiedPackages({ commit: COMMIT, output, github: github([run(7)]), download }), { code: 'EEXIST' });
  assert.equal(downloads.length, 1, 'packages fetched before are never mixed with others');
});

test('a tag passes only with a signature GitHub verifies', () => {
  const object = 'c'.repeat(40), calls = [];
  const answer = value => endpoint => { calls.push(endpoint); return value; };
  assert.deepEqual(githubTagProblems('v1.2.3', object, answer({ tag: 'v1.2.3', verification: { verified: true, reason: 'valid' } })), []);
  assert.deepEqual(calls, [`git/tags/${object}`]);
  for (const [value, problem] of [
    [{ tag: 'v1.2.3', verification: { verified: false, reason: 'unknown_key' } }, 'GitHub does not verify the signature of v1.2.3 (unknown_key)'],
    [{ tag: 'v1.2.3' }, 'GitHub does not verify the signature of v1.2.3 (no answer)'],
    // Another tag's signed object, pushed under this name.
    [{ tag: 'v1.2.2', verification: { verified: true, reason: 'valid' } }, 'tag v1.2.3 points to the signed tag object of v1.2.2'],
  ]) {
    const problems = githubTagProblems('v1.2.3', object, answer(value));
    assert.equal(problems.length, 1);
    assert.ok(problems[0].startsWith(problem), problems[0]);
  }
});
