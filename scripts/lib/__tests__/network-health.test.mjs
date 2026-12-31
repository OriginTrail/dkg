import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const { scripts } = JSON.parse(read('package.json'));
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
  updated_at: `2026-12-${31 - offset}T04:28:11Z`,
  status: 'completed', conclusion: 'success', created_at: `2026-12-${31 - offset}T02:28:${parent ? '01' : '03'}Z`,
});
function full(list = manifest, selection = 'night', revision = commit) {
  const suites = suitesFromManifest(list);
  const jobs = planJobs(suites, { selection });
  return summarizeRun(jobs, jobs.map(job => ({
    name: job.name, commit: revision, attempt: 1, version: '10.2.7', problem: null, stores: job.network === 'none' ? 'no devnet' : stores,
    suites: job.suites.map(id => ({ id, result: 'PASS', seconds: 60 })),
  })), revision, 'success', suites);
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
    definitions: sha => { assert.equal(sha, commit); return { manifest, scripts }; },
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

test('Dec 30–31 replay includes all three advisory failures, known issues, overlap uncertainty and the tested commit', () => {
  // Use the old 98-entry inventory. #4622 added two more and dropped the two known-fault notes.
  const historical = structuredClone(manifest);
  historical.networkExtras.push({ id: 'v10-stress', minutes: 1 });
  for (let n = 0; n < 91; n++) historical.networkExtras.push({ id: 'other-' + n, minutes: 1 });
  for (const [i, id] of FIXES.entries()) historical.networkExtras.find(s => s.id === id).known = { what: 'fault', issue: i ? null : 4504 };
  const nights = [52886449805, 52663033520].map((id, i) => {
    const table = full(historical);
    delete table.tracksPromotionOverlap;
    row(table, 'v10-stress').stores = { ...stores, node7: 'unknown' };
    for (const suite of FIXES) fail(row(table, suite));
    if (i === 1) fail(row(table, 'one-graph-promotion'));
    return observation({ run: { ...runAt(i, false), id, conclusion: i ? 'success' : 'failure' }, manifest: historical, scripts, table });
  });
  const green = review([nights[1]]);
  assert.equal(green.verdict, 'INVESTIGATE');
  assert.match(markdown(green), /95\/98 passed/);
  for (const id of [...FIXES, 'one-graph-promotion']) assert.ok(markdown(green).includes(`\`${id}\` | failure`));
  const report = review(nights);
  assert.match(markdown(report), /96\/98 passed/);
  assert.ok(markdown(report).includes(commit));
  assert.match(markdown(report), /52663033520\) \/ 1/);
  assert.equal(row(nights[1], 'one-graph-promotion').state, 'fail');
  assert.match(markdown(green), /failure \(overlap unknown\)/);
  assert.equal(row(report.current, 'one-graph-promotion').trend, 'pass (previous overlap unknown)');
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
  children[0].run_attempt = 2;
  tables[0].rows.forEach(r => { r.attempt = 2; });
  const rerun = candidate(commit, 200, undefined, source);
  assert.equal(rerun.verdict, 'INVESTIGATE');
  assert.deepEqual(rerun.fixes.map(f => f.verdict), ['INVESTIGATE', 'INVESTIGATE']);
  assert.throws(() => candidate('b'.repeat(40), 200, undefined, source), /SHA/);
  assert.throws(() => candidate(commit.slice(0, 10), 200, undefined, source), /full candidate/);
  tables[0].commit = 'b'.repeat(40);
  assert.throws(() => candidate(commit, 200, undefined, source), /Invalid network/);
});

test('a candidate can demonstrate recovery only against a complete first-attempt comparison', () => {
  const { source, children, tables } = fixtures(2);
  const compare = () => candidate(commit, 200, 201, source);
  const baseline = tables[1];
  children[1].conclusion = baseline.networkResult = 'failure';
  baseline.passed = false;
  fail(row(baseline, 'greenfield-10min'));
  const report = compare();
  assert.equal(report.verdict, 'PASS');
  assert.equal(row(report.current, 'greenfield-10min').trend, 'recovered');
  const complete = baseline.rows;
  baseline.rows = [row(baseline, 'greenfield-10min')];
  assert.throws(compare, /complete first-attempt baseline/);
  baseline.rows = complete;
  children[1].run_attempt = 2;
  complete.forEach(r => { r.attempt = 2; });
  assert.throws(compare, /complete first-attempt baseline/);
});

test('partial and retried nights show the current result without claiming a recovery or instability', () => {
  for (const i of [0, 1]) {
    for (const change of [
      f => { f.tables[i].rows = [row(f.tables[i])]; },
      f => { f.children[i].run_attempt = 2; f.tables[i].rows.forEach(r => { r.attempt = 2; }); },
      f => { f.parents[i].run_attempt = f.receipts[i].attempt = 2; },
    ]) {
      const f = fixtures(3);
      fail(row(f.tables[1]));
      change(f);
      const suite = row(scheduledReview({ ...dispatch, attempt: f.parents[0].run_attempt }, f.source).current);
      assert.equal(suite.trend, 'pass');
      assert.equal(suite.unstable, false);
    }
  }
});

test('a partial or retried night separates two genuine changes in outcome', () => {
  for (const interrupt of [
    f => { f.tables[2].rows = [row(f.tables[2])]; },
    f => { f.children[2].run_attempt = 2; f.tables[2].rows.forEach(r => { r.attempt = 2; }); },
  ]) {
    const f = fixtures(4);
    fail(row(f.tables[1]));
    fail(row(f.tables[2]));
    assert.equal(row(f.report().current).unstable, true);
    interrupt(f);
    const suite = row(f.report().current);
    assert.equal(suite.trend, 'recovered');
    assert.equal(suite.unstable, false);
  }
});

test('a gap resets the change count without hiding a real flip and return', () => {
  for (const interrupt of [
    f => { f.parents.splice(2, 1); },
    f => { f.tables[2].rows = [row(f.tables[2])]; },
    f => { f.children[2].run_attempt = 2; f.tables[2].rows.forEach(r => { r.attempt = 2; }); },
  ]) {
    const f = fixtures();
    for (const i of [1, 4, 5, 6]) fail(row(f.tables[i]));
    assert.equal(row(f.report().current).unstable, true);
    interrupt(f);
    assert.equal(row(f.report().current).unstable, false);
    Object.assign(row(f.tables[5]), { passed: true, result: 'PASS' });
    assert.equal(row(f.report().current).unstable, true);
  }
});

test('health distinguishes numeric failures and node exits from absent or unknown results', () => {
  const f = fixtures(1);
  const entry = fail(row(f.tables[0]));
  for (const [result, state] of [
    ['FAIL:12', 'fail'], ['FAIL:NODE_DOWN', 'fail'], ['MISSING', 'missing'], ['NO_RESULT', 'missing'],
    ['PENDING', 'missing'], ['NOT_RUN', 'missing'], ['FAIL:0', 'invalid'], ['FAIL:OTHER', 'invalid'], [['PASS'], 'invalid'],
  ]) {
    entry.result = result;
    assert.equal(row(f.report().current).state, state, String(result));
  }
});

test('incomplete, stale, contradictory and duplicate rows never pass or advance a streak', () => {
  for (const [state, mutate] of [
    ['skipped', r => Object.assign(r, { passed: false, result: 'SKIPPED' })],
    ['unexercised', r => { r.notRun = 1; }],
    ['interrupted', r => Object.assign(r, { passed: false, result: 'CANCELLED' })],
    ['invalid', r => { r.passed = false; }],
    ['invalid', r => { r.commit = 'c'.repeat(40); }],
    ['invalid', r => { r.attempt = 2; }],
    ['invalid', r => { r.stores = { ...stores, node4: 'oxigraph-server' }; }],
    ['invalid', r => { r.stores = { ...stores, node6: 'blazegraph' }; }],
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

test('a missing promotion overlap differs from an ordinary assertion failure on the same exit code', () => {
  const f = fixtures();
  const id = 'one-graph-promotion';
  row(f.tables[0], id).note = 'earlier overlap not exercised, later attempt succeeded';
  assert.equal(row(f.report().current, id).state, 'pass');
  const failed = fail(row(f.tables[0], id));
  assert.equal(row(f.report().current, id).state, 'fail');
  failed.notRun = 1;
  const report = f.report();
  assert.equal(row(report.current, id).state, 'unexercised');
  assert.equal(report.verdict, 'INVESTIGATE');
  assert.deepEqual(report.proposal, []);
});

test('only a measured promotion failure can demonstrate a recovery', () => {
  const f = fixtures(2);
  const id = 'one-graph-promotion';
  fail(row(f.tables[1], id));
  const compare = () => candidate(commit, 200, 201, f.source);
  assert.equal(row(compare().current, id).trend, 'recovered');
  delete f.tables[1].tracksPromotionOverlap;
  assert.equal(row(compare().current, id).trend, 'pass (previous overlap unknown)');
  fail(row(f.tables[0], id));
  assert.equal(row(compare().current, id).trend, 'failure (previous overlap unknown)');
});

test('a suite added six nights ago cannot borrow a seventh pass from an older manifest', () => {
  const f = fixtures();
  const older = 'b'.repeat(40);
  const id = 'one-graph-promotion';
  const previous = { ...manifest, networkExtras: manifest.networkExtras.filter(s => s.id !== id) };
  f.children[6].head_sha = older;
  f.tables[6] = full(previous, 'night', older);
  f.source.definitions = sha => ({ manifest: sha === older ? previous : manifest, scripts });
  const report = f.report();
  assert.equal(report.previous[5].complete, true);
  assert.equal(row(report.current, id).streak, 6);
  assert.ok(!report.proposal.some(job => job.affectedSuites.includes(id)));
  assert.ok(report.proposal.some(job => job.id === FIXES[0]));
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

test('a store-only Vitest pass cannot certify share expiration or earn promotion', () => {
  const f = fixtures();
  const altered = structuredClone(manifest);
  const suite = altered.networkExtras.find(s => s.id === FIXES[0]);
  f.source.definitions = () => ({ manifest: altered, scripts });
  suite.args = [];
  assert.equal(candidate(commit, 200, undefined, f.source).verdict, 'PASS');
  for (const args of [['-t', 'every kind of store takes part'], '--passWithNoTests', {}]) {
    suite.args = args;
    const report = candidate(commit, 200, undefined, f.source);
    assert.equal(report.verdict, 'INVESTIGATE');
    assert.equal(report.fixes[0].verdict, 'INVESTIGATE');
    assert.equal(row(report.current).state, 'invalid');
    assert.equal(row(report.current, FIXES[1]).state, 'pass');
    assert.deepEqual(f.report().proposal, []);
  }
});

test('a filtered or missing root command cannot certify expiration even on a green suite', () => {
  const f = fixtures();
  const name = 'test:devnet:answers-expired-shares';
  for (const command of [undefined, scripts[name] + ' -t "every kind of store takes part"']) {
    f.source.definitions = () => ({ manifest, scripts: { ...scripts, [name]: command } });
    const report = candidate(commit, 200, undefined, f.source);
    assert.equal(report.verdict, 'INVESTIGATE');
    assert.equal(report.fixes[0].verdict, 'INVESTIGATE');
    assert.deepEqual(report.current.rows.filter(r => r.state !== 'pass').map(r => r.id), ['answers-expired-shares']);
    assert.deepEqual(f.report().proposal, []);
  }
});

test('scheduled changes compare adjacent UTC dates only, explicit candidate comparisons can span gaps', () => {
  for (const offset of [2, 11]) {
    const f = fixtures(3);
    for (const i of [1, 2]) {
      f.parents[i].created_at = runAt(offset + i - 1, true).created_at;
      f.children[i].created_at = runAt(offset + i - 1, false).created_at;
    }
    fail(row(f.tables[1]));
    const report = f.report();
    assert.equal(row(report.current).trend, 'pass');
    assert.equal(row(report.current).unstable, false);
    assert.equal(row(report.current).streak, 1);
    assert.equal(report.previous[0].date, '2026-12-30');
    assert.equal(report.previous[0].error, 'Missing scheduled night');
    assert.equal(report.previous.some(n => n.id === 201), offset < 7);
    assert.equal(row(candidate(commit, 200, 201, f.source).current).trend, 'recovered');
  }
});

test('a unique canary child must be created within the dispatcher time window', () => {
  const f = fixtures();
  const later = { ...runAt(2, false), id: 207 };
  f.children.push(later);
  f.tables.push(full());
  f.receipts[2].child = later.id;
  assert.ok(f.report().proposal.length);
  later.created_at = '2026-12-29T04:28:12Z';
  const report = f.report();
  assert.equal(report.previous[1].error, 'Missing or invalid nightly evidence');
  assert.deepEqual(report.proposal, []);
});

test('a later queued dispatcher on the current UTC date prevents a proposal', () => {
  const f = fixtures();
  assert.ok(f.report().proposal.length);
  const later = { ...f.parents[0], id: 333, created_at: '2026-12-31T04:00:00Z', status: 'queued' };
  f.parents.unshift(later);
  const report = f.report();
  assert.equal(report.current.error, 'Duplicate dispatchers');
  assert.equal(report.verdict, 'INVESTIGATE');
  assert.deepEqual(report.proposal, []);
  later.created_at = '2027-01-01T02:23:00Z';
  assert.ok(f.report().proposal.length);
});

test('missing UTC dates, manual dispatches, duplicate receipts and reruns cannot fill a seven-night window', () => {
  for (const change of [
    f => { f.parents[2].created_at = f.parents[3].created_at; },
    f => { f.parents[7].created_at = f.parents[6].created_at; },
    f => { f.parents[7].created_at = f.parents[0].created_at; },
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
  assert.deepEqual(job.steps.at(-1).with.path.trim().split('\n'), [
    '${{ runner.temp }}/nightly-child.json',
    '${{ runner.temp }}/network-review.json',
    '${{ runner.temp }}/network-proposal.json',
  ]);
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
  assert.deepEqual(FIXES, ['answers-expired-shares', 'rfc38-member-from-member']);
  assert.equal(expiration.env.DKG_REQUIRE_ALL_STORES, '1');
  assert.deepEqual(catchUp.args, ['member-from-member']);
  assert.equal(catchUp.script, 'scripts/devnet-test-rfc38-late-joiner.sh');
  for (const id of FIXES) assert.ok(!actual.networkExtras.find(s => s.id === id).known);
  for (const id of FIXES) {
    const altered = structuredClone(manifest);
    const suite = altered.networkExtras.find(s => s.id === id);
    if (id === FIXES[0]) suite.env.DKG_REQUIRE_ALL_STORES = '0';
    else suite.args = [];
    f.source.definitions = () => ({ manifest: altered, scripts });
    const report = check();
    assert.equal(report.verdict, 'INVESTIGATE');
    assert.deepEqual(report.current.rows.filter(r => r.state !== 'pass').map(r => r.id), [id]);
  }
});

test('the CLI downloads only the exact table, fails closed and records the scheduled link', t => {
  const dir = mkdtempSync(join(tmpdir(), 'network-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const api = join(dir, 'api');
  mkdirSync(api);
  const save = (file, value) => writeFileSync(join(api, file), JSON.stringify(value));
  const f = fixtures();
  const routes = new Map();
  function serve(path, file, value) {
    routes.set(path, file);
    save(file, value);
  }
  function archive(run, name, file, data) {
    const item = { id: 500 + run.id, name, expired: false, size_in_bytes: 2000, workflow_run: { id: run.id, head_sha: commit } };
    serve(`actions/runs/${run.id}/artifacts?name=${name}`, 'listing-' + run.id, { total_count: 1, artifacts: [item] });
    const zip = item.id + '.zip';
    routes.set(`actions/artifacts/${item.id}/zip`, zip);
    save(file, data);
    execFileSync('zip', ['-q', zip, file], { cwd: api });
    return item;
  }
  serve('actions/runs/100', 'parent', f.parents[0]);
  serve('contents/devnet/suites.json?ref=' + commit, 'manifest', { content: Buffer.from(JSON.stringify(manifest)).toString('base64') });
  const pkg = command => serve('contents/package.json?ref=' + commit, 'package', {
    content: Buffer.from(JSON.stringify({ scripts: { 'test:devnet:answers-expired-shares': command } })).toString('base64'),
  });
  const command = scripts['test:devnet:answers-expired-shares'];
  pkg(command);
  serve('actions/workflows/nightly-ci.yml/runs?branch=main&event=schedule&per_page=10', 'history', { workflow_runs: f.parents });
  const receipt = i => archive(f.parents[i], 'network-review', 'nightly-child.json', f.receipts[i]);
  const table = i => archive(f.children[i], 'network-tests-table', 'network-tests.json', f.tables[i]);
  for (const [i, child] of f.children.entries()) {
    serve('actions/runs/' + child.id, 'child-' + child.id, child);
    table(i);
    if (i > 0) receipt(i);
  }
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
set -eu
cd "$RUNNER_TEMP/api"
test "$1" = api && test "$#" = 2 || exit 8
case "$2" in
${[...routes].map(([path, file]) => `  'repos/OriginTrail/dkg/${path}') cat ${file} ;;`).join('\n')}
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
  pkg(command + ' -t "every kind of store takes part"');
  assert.equal(direct().status, 1);
  pkg(command);
  const saved = name => JSON.parse(readFileSync(join(dir, name), 'utf8'));
  assert.equal(run('nightly').status, 0);
  const expected = f.report().proposal;
  assert.ok(expected.length > 0);
  assert.deepEqual(saved('network-proposal.json'), { commit, jobs: expected });
  assert.deepEqual(saved('network-review.json').previous.map(n => n.id), [201, 202, 203, 204, 205, 206]);
  f.receipts[3].attempt = 2;
  receipt(3);
  assert.equal(run('nightly').status, 0);
  assert.deepEqual(saved('network-proposal.json'), { commit, jobs: [] });
  assert.equal(saved('network-review.json').previous[2].error, 'Missing or invalid nightly evidence');
  f.receipts[3].attempt = 1;
  receipt(3);
  assert.equal(run('nightly').status, 0);
  assert.deepEqual(saved('network-proposal.json'), { commit, jobs: expected });
  fail(row(f.tables[0]));
  const item = table(0);
  assert.equal(direct().status, 1);
  writeFileSync(env.GITHUB_STEP_SUMMARY, '');
  const night = run('nightly');
  assert.equal(night.status, 0, night.stderr);
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
  assert.match(summary, /Network review — INVESTIGATE/);
  assert.ok(summary.includes('`answers-expired-shares` | new failure'));
  assert.deepEqual(saved('nightly-child.json'), { parent: 100, child: 200, attempt: 1 });
  // Fail only the affected advisory job. Other clean jobs retain all seven nights.
  const remaining = expected.filter(job => !job.affectedSuites.includes(FIXES[0]));
  assert.ok(remaining.length > 0 && remaining.length < expected.length);
  assert.deepEqual(saved('network-proposal.json'), { commit, jobs: remaining });
  assert.equal(saved('network-review.json').current.id, 200);
  for (const bad of [{ expired: true }, { size_in_bytes: 5_000_000 }, { workflow_run: { id: 201, head_sha: commit } }]) {
    save('listing-200', { total_count: 1, artifacts: [{ ...item, ...bad }] });
    assert.equal(direct().status, 2);
  }
});
