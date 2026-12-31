import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { candidate, scheduledReview } from '../../ci/review-network.mjs';
import { FIXES, markdown, observation, review } from '../qa/network-health.mjs';
import { planJobs, suitesFromManifest } from '../qa/devnet-suites.mjs';
import { summarizeRun } from '../qa/network-report.mjs';

const read = file => readFileSync(new URL('../../../' + file, import.meta.url), 'utf8');
const actual = JSON.parse(read('devnet/suites.json'));
// Keep the fixture stable as suites are added or promoted. Use production commands and the real planner.
const manifest = {
  comprehensive: actual.comprehensive.filter(s => ['rc11-promote-crash', 'rc11-promote-finish'].includes(s.id)),
  networkExtras: actual.networkExtras.filter(s => [...FIXES, 'one-graph-promotion', 'greenfield-10min'].includes(s.id))
    .map(s => ({ ...s, required: s.id === 'greenfield-10min', known: undefined })),
};
const repository = { full_name: 'OriginTrail/dkg' };
const commit = '4dbc5f23d3874d95f7c75b71dc3dc06c69939c8b';
const stores = { node1: 'oxigraph-server', node2: 'oxigraph-server', node3: 'blazegraph', node4: 'blazegraph', node5: 'sparql-http', node6: 'sparql-http' };
const runAt = (offset, parent) => ({
  id: (parent ? 100 : 200) + offset, head_sha: commit, run_attempt: 1, repository, head_repository: repository,
  path: parent ? '.github/workflows/nightly-ci.yml' : '.github/workflows/ci.yml',
  event: parent ? 'schedule' : 'workflow_dispatch', head_branch: parent ? 'main' : 'testnet-canary',
  status: 'completed', conclusion: 'success', created_at: `2026-12-${31 - offset}T02:28:${parent ? '01' : '03'}Z`,
});
function full(list = manifest, selection = 'night') {
  const suites = suitesFromManifest(list);
  const jobs = planJobs(suites, { selection });
  return summarizeRun(jobs, jobs.map(job => ({
    name: job.name, commit, attempt: 1, version: '10.2.7', problem: null, stores: job.network === 'none' ? 'no devnet' : stores,
    suites: job.suites.map(id => ({ id, result: 'PASS', seconds: 60 })),
  })), commit, 'success', suites);
}
const row = (table, id = FIXES[0]) => table.rows.find(r => r.id === id);
const fail = entry => Object.assign(entry, { result: 'FAIL:1', passed: false });
const dispatch = { parentId: 100, attempt: 1, child: 200, result: 'success' };

function fixtures(days = 7) {
  const parents = Array.from({ length: days }, (_, index) => runAt(index, true));
  parents[0].status = 'in_progress';
  parents[0].conclusion = null;
  const children = parents.map((_, index) => runAt(index, false));
  const tables = parents.map(() => full());
  const receipts = parents.map((p, i) => ({ parent: p.id, attempt: p.run_attempt, child: children[i].id }));
  const source = {
    previous: () => parents,
    run: id => [...parents, ...children].find(r => r.id === id),
    manifest: sha => { assert.equal(sha, commit); return manifest; },
    artifact(run, name, file) {
      if (name === 'network-review') {
        assert.equal(file, 'nightly-child.json');
        return receipts[run.id - 100];
      }
      assert.deepEqual([name, file], ['network-tests-table', 'network-tests.json']);
      return tables[run.id - 200];
    },
  };
  return { source, parents, children, tables, receipts, report: () => scheduledReview(dispatch, source) };
}

test('Dec 30–31 replay includes all three advisory failures, known issues, recoveries and the tested commit', () => {
  // Use the old 98-entry inventory. #4622 added two more and dropped the two known-fault notes.
  const historical = structuredClone(manifest);
  for (let n = 0; n < 92; n++) historical.networkExtras.push({ id: 'other-' + n, minutes: 1 });
  for (const [i, id] of FIXES.entries()) historical.networkExtras.find(s => s.id === id).known = { what: 'fault', issue: i ? null : 4504 };
  const nights = [52886449805, 52663033520].map((id, i) => {
    const table = full(historical);
    for (const suite of FIXES) fail(row(table, suite));
    if (i === 1) fail(row(table, 'one-graph-promotion'));
    return observation({ run: { ...runAt(i, false), id, conclusion: i ? 'success' : 'failure' }, manifest: historical, table });
  });
  const green = review([nights[1]]);
  assert.equal(green.verdict, 'INVESTIGATE');
  assert.match(markdown(green), /95\/98 passed/);
  for (const id of [...FIXES, 'one-graph-promotion']) assert.ok(markdown(green).includes(`\`${id}\` | failure`));
  const report = review(nights);
  assert.match(markdown(report), /96\/98 passed/);
  assert.ok(markdown(report).includes(commit));
  assert.match(markdown(report), /52663033520\) \/ 1/);
  assert.equal(row(report.current, 'one-graph-promotion').trend, 'recovered');
  for (const id of FIXES) {
    assert.equal(row(report.current, id).trend, 'repeated failure');
    assert.equal(row(report.current, id).known, true);
  }
});

test('full direct candidate passes both claimed fixes, no manual run earns a night', () => {
  const { source, children, tables } = fixtures();
  assert.equal(candidate(commit, 200, undefined, source).verdict, 'PASS');
  children[0].path = '.github/workflows/network-tests.yml';
  tables[0] = full(manifest, 'all');
  const report = candidate(commit, 200, undefined, source);
  assert.equal(report.verdict, 'PASS');
  assert.deepEqual(report.fixes.map(f => f.verdict), ['PASS', 'PASS']);
  assert.equal(row(report.current).streak, 0);
  assert.deepEqual(report.proposal, []);
  assert.throws(() => candidate('b'.repeat(40), 200, undefined, source), /SHA/);
  assert.throws(() => candidate(commit.slice(0, 10), 200, undefined, source), /full candidate/);
  tables[0].commit = 'b'.repeat(40);
  assert.throws(() => candidate(commit, 200, undefined, source), /Invalid network/);
});

test('incomplete, stale, contradictory and duplicate rows never pass or advance a streak', () => {
  for (const [state, mutate] of [
    ['skipped', r => Object.assign(r, { passed: false, result: 'SKIPPED' })],
    ['unexercised', r => { r.notRun = 1; }],
    ['unexercised', r => { fail(r).note = 'one or more cases not exercised'; }],
    ['interrupted', r => Object.assign(r, { passed: false, result: 'CANCELLED' })],
    ['invalid', r => { r.passed = false; }],
    ['invalid', r => { r.commit = 'c'.repeat(40); }],
    ['invalid', r => { r.attempt = 2; }],
    ['invalid', r => { r.stores = { ...stores, node4: 'oxigraph-server' }; }],
    ['invalid', r => { r.job = 'other'; }],
    ['invalid', r => { r.advisory = false; }],
    ['invalid', r => { r.problem = 'setup failed'; }],
    ['unstable', (r, t) => t.rows.push(fail({ ...r }))],
    ['missing', (r, t) => { t.rows = t.rows.filter(other => r !== other); }],
  ]) {
    const f = fixtures();
    mutate(row(f.tables[0]), f.tables[0]);
    const report = f.report();
    assert.equal(row(report.current).state, state);
    assert.equal(report.verdict, 'INVESTIGATE', state);
    assert.deepEqual(report.proposal, [], state);
    assert.equal(report.fixes[0].verdict, 'INVESTIGATE', state);
  }
});

test('seven scheduled first passes produce a reviewable job proposal, six do not', () => {
  assert.deepEqual(fixtures(6).report().proposal, []);
  const report = fixtures().report();
  assert.deepEqual(report.fixes.map(f => f.verdict), ['PASS', 'PASS']);
  for (const id of FIXES) assert.deepEqual(report.proposal.find(job => job.id === id), { id, required: true, affectedSuites: [id] });
  const shared = report.proposal.find(job => job.id === 'rc11-promote-crash');
  assert.deepEqual(shared.affectedSuites, ['rc11-promote-crash', 'rc11-promote-finish']);
  assert.ok(!report.proposal.some(job => ['greenfield-10min', 'rc11-promote-finish'].includes(job.id)));
  assert.equal(manifest.networkExtras.filter(s => s.required).length, 1);
});

test('missing UTC dates, manual dispatches, duplicate receipts and reruns cannot fill a seven-night window', () => {
  for (const change of [
    f => { f.parents[2].created_at = f.parents[3].created_at; },
    f => { f.parents.splice(3, 1); },
    f => { f.parents[2].event = 'workflow_dispatch'; },
    f => { f.parents[2].run_attempt = f.receipts[2].attempt = 2; },
    f => { f.parents[2].conclusion = 'failure'; },
    f => { f.receipts[2] = null; },
    f => { f.receipts[2].parent = 101; },
    f => { f.receipts[2].child = 201; },
    f => { f.children[2].head_branch = 'main'; },
    f => { f.children[2].conclusion = 'failure'; },
    f => { f.children[2].run_attempt = 2; f.tables[2].rows.forEach(r => { r.attempt = 2; }); },
    f => { f.tables[2].rows.pop(); },
    f => { f.tables[2].passed = false; },
    f => { f.tables[2].networkResult = 'cancelled'; },
    f => { f.source.previous = () => { throw new Error('503'); }; },
  ]) {
    const f = fixtures(8);
    change(f);
    assert.deepEqual(f.report().proposal, [], change.toString());
  }
});

test('advisory faults, shared networks and interrupted streaks are visible even after a recovery', () => {
  const f = fixtures();
  fail(row(f.tables[0]));
  fail(row(f.tables[2]));
  fail(row(f.tables[2], 'rc11-promote-finish'));
  row(f.tables[1], FIXES[1]).known = { what: 'product fault', issue: null };
  const report = f.report();
  assert.equal(row(report.current).trend, 'new failure');
  assert.equal(row(report.current).unstable, true);
  assert.equal(row(report.current, FIXES[1]).streak, 1);
  assert.equal(report.fixes[1].verdict, 'PASS');
  assert.ok(!report.proposal.some(job => [...FIXES, 'rc11-promote-crash'].includes(job.id)));
  assert.ok(report.proposal.length > 0);
  assert.equal(scheduledReview({ ...dispatch, result: 'failure' }, f.source).proposal.length, 0);
});

test('scheduled parent keeps the dispatcher isolated and the exact child tied to a read-only advisory report', () => {
  const workflow = parse(read('.github/workflows/nightly-ci.yml'));
  const job = workflow.jobs['network-review'];
  assert.equal(job.needs, 'nightly');
  assert.equal(job['continue-on-error'], true);
  assert.deepEqual(job.permissions, { actions: 'read', contents: 'read' });
  assert.match(job.if, /always\(\).*github\.event_name == 'schedule'/);
  assert.equal(workflow.jobs.nightly.outputs.child, '${{ steps.dispatch.outputs.run_id }}');
  const step = job.steps.find(s => s.run);
  assert.equal(step.env.CI_RUN_ID, '${{ needs.nightly.outputs.child }}');
  assert.equal(step.env.DISPATCH_RESULT, '${{ needs.nightly.result }}');
  assert.match(step.run, /review-network.mjs nightly$/);
  assert.equal(job.steps.at(-1).with.name, 'network-review');
  assert.equal(job.steps.at(-1).if, 'always()');
});

test('candidate data comes from the intended workflow and the claimed setup still exercises both fixes', () => {
  const f = fixtures();
  const check = () => candidate(commit, 200, undefined, f.source);
  const apply = (fields, expected) => {
    const saved = f.children[0];
    f.children[0] = { ...saved, ...fields };
    assert.throws(check, expected);
    f.children[0] = saved;
  };
  apply({ path: '.github/workflows/other.yml' }, /Wrong network/);
  apply({ event: 'pull_request' }, /Wrong network/);
  apply({ repository: { full_name: 'fork/dkg' } }, /Wrong network/);
  apply({ status: 'in_progress' }, /Wrong network/);
  assert.throws(() => candidate(commit, 200, 200, f.source), /different preceding/);
  const [expiration, catchUp] = FIXES.map(id => manifest.networkExtras.find(s => s.id === id));
  assert.equal(expiration.env.DKG_REQUIRE_ALL_STORES, '1');
  assert.deepEqual(catchUp.args, ['member-from-member']);
  assert.equal(catchUp.script, 'scripts/devnet-test-rfc38-late-joiner.sh');
  for (const id of FIXES) assert.ok(!actual.networkExtras.find(s => s.id === id).known);
  for (const id of FIXES) {
    const altered = structuredClone(manifest);
    const suite = altered.networkExtras.find(s => s.id === id);
    if (id === FIXES[0]) suite.env.DKG_REQUIRE_ALL_STORES = '0';
    else suite.args = [];
    f.source.manifest = () => altered;
    assert.equal(check().verdict, 'INVESTIGATE');
  }
});

test('the CLI downloads only the exact table, fails closed and records the scheduled link', t => {
  const dir = mkdtempSync(join(tmpdir(), 'network-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value));
  const f = fixtures(1);
  save('parent', f.parents[0]);
  save('child', f.children[0]);
  save('manifest', { content: Buffer.from(JSON.stringify(manifest)).toString('base64') });
  const item = { id: 789, name: 'network-tests-table', expired: false, size_in_bytes: 2000, workflow_run: { id: 200, head_sha: commit } };
  save('listing', { total_count: 1, artifacts: [item] });
  const archive = () => {
    save('network-tests.json', f.tables[0]);
    execFileSync('zip', ['-q', 'table.zip', 'network-tests.json'], { cwd: dir });
  };
  archive();
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
set -eu
cd "$RUNNER_TEMP"
test "$1" = api && test "$#" = 2 || exit 8
case "$2" in
  repos/OriginTrail/dkg/actions/runs/100) cat parent ;;
  repos/OriginTrail/dkg/actions/runs/200) cat child ;;
  repos/OriginTrail/dkg/actions/runs/200/artifacts'?name=network-tests-table') cat listing ;;
  repos/OriginTrail/dkg/actions/artifacts/789/zip) cat table.zip ;;
  repos/OriginTrail/dkg/contents/devnet/suites.json'?ref=${commit}') cat manifest ;;
  repos/OriginTrail/dkg/actions/workflows/nightly-ci.yml/runs'?branch=main&event=schedule&per_page=10') echo '{"workflow_runs":[]}' ;;
  *) exit 9 ;;
esac
`, { mode: 0o755 });
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH, RUNNER_TEMP: dir,
    CI_RUN_ID: '200', GITHUB_RUN_ID: '100', GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_NAME: 'schedule',
    GITHUB_REPOSITORY: repository.full_name, GITHUB_STEP_SUMMARY: join(dir, 'summary'), DISPATCH_RESULT: 'success' };
  const run = (...args) => spawnSync(process.execPath, ['scripts/ci/review-network.mjs', ...args], { env, encoding: 'utf8' });
  const direct = () => run('candidate', commit, '200');
  const good = direct();
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /Network review — PASS/);
  fail(row(f.tables[0]));
  archive();
  assert.equal(direct().status, 1);
  const night = run('nightly');
  assert.equal(night.status, 0, night.stderr);
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /INVESTIGATE/);
  const saved = name => JSON.parse(readFileSync(join(dir, name), 'utf8'));
  assert.deepEqual(saved('nightly-child.json'), { parent: 100, child: 200, attempt: 1 });
  assert.deepEqual(saved('network-proposal.json'), { commit, jobs: [] });
  assert.equal(saved('network-review.json').current.id, 200);
  for (const bad of [{ expired: true }, { size_in_bytes: 5_000_000 }, { workflow_run: { id: 201, head_sha: commit } }]) {
    save('listing', { total_count: 1, artifacts: [{ ...item, ...bad }] });
    assert.equal(direct().status, 2);
  }
});
