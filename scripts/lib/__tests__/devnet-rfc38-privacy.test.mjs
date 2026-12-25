// The RFC-38 privacy suites (lu7, e2e, cross-cg) judged on stand-in answers.
// Most tests run the script itself in a temporary checkout: `curl` and `sleep`
// on PATH are stand-ins, and so are the publish helpers, which are not under
// test. The many forms of an invalid answer go to the shared functions alone.
// No devnet, Docker or network.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('../..', import.meta.url));
const CURATOR = 5, MEMBER = 6;
const HEX32 = `0x${'ab'.repeat(32)}`;
const AGENT = `0x${'cd'.repeat(20)}`;

// `curl` as the scripts call it: a plain call prints the body, a captured one
// (-o, -w, -D) writes the body and the headers to files and prints the status.
const CURL = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2), option = {};
let url = '';
for (let i = 0; i < args.length; i += 1) {
  if (['-o', '-w', '-D', '-X', '-d', '--data', '-H', '--max-time', '--connect-timeout'].includes(args[i])) option[args[i]] = args[i += 1];
  else if (!args[i].startsWith('-')) url = args[i];
}
const { port, pathname } = new URL(url);
const request = JSON.parse(option['-d'] ?? option['--data'] ?? '{}');
const { answers, denialLine } = JSON.parse(fs.readFileSync(process.env.STAND_IN_PLAN, 'utf8'));
const graph = request.contextGraphId ?? request.id ?? '';
const planned = answers.find(a => a.node === port - 9200 && a.path === pathname && graph.includes(a.graph ?? ''));
const served = planned && (Array.isArray(planned.answer) ? planned.answer : [planned.answer]);
const asked = process.env.STAND_IN_PLAN + '.asked-' + answers.indexOf(planned);
const turn = fs.existsSync(asked) ? fs.readFileSync(asked, 'utf8').length : 0;
if (planned) fs.appendFileSync(asked, '.');
const answer = served ? served[Math.min(turn, served.length - 1)]
  : { status: 500, body: { error: 'unplanned ' + option['-X'] + ' ' + port + pathname } };
if (planned?.outsider && denialLine) fs.appendFileSync(process.env.DEVNET_DIR + '/node${CURATOR}/daemon.log', 'Denied sync request for "' + graph + '" from peer p\\n');
if (answer.exit) { if (option['-w']) process.stdout.write('000'); process.exit(answer.exit); }
const body = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
if (option['-D']) fs.writeFileSync(option['-D'], 'HTTP/1.1 ' + answer.status + ' x\\r\\n\\r\\n');
if (option['-o']) fs.writeFileSync(option['-o'], body); else process.stdout.write(body);
if (option['-w']) process.stdout.write(String(answer.status));
`;

const PUBLISH_HELPERS = `
devnet_create_shared_ka() { node -e 'console.log(JSON.stringify({ triplesWritten: JSON.parse(process.argv[1]).quads.length, shareOperationId: "op" }))' "$2"; }
devnet_publish_swm_all_roots() { echo '{"status":"confirmed","txHash":"${HEX32}","kaId":"7","blockNumber":1}'; }
devnet_publish_load_state() { :; }
devnet_publish_root_count() { echo 6; }
devnet_publish_ka_id_at() { echo 7; }
devnet_publish_ka_id_for_root() { echo 7; }
devnet_kc_merkle_root() { echo ${HEX32}; }
devnet_kcs_readback_all_published() { :; }
devnet_verify_each_published_root() { :; }
`;

const ok = body => ({ status: 200, body });
const rows = (...bindings) => ok({ result: { type: 'bindings', bindings }, phases: {} });
const secret = letter => ({ s: `urn:xcg:1/${letter}/secret`, p: 'http://schema.org/value', o: letter === 'A' ? '"shared-secret-A"' : '"curator-only-secret-B"' });
// The catch-up route's answer. A denied caller gets this shape with a count of
// 0: with the curator among the results when it was asked, without it when the
// caller's own node refused first.
const catchup = (count, asked = true) => ok({
  ok: true, peersAttempted: asked ? 1 : 0, totalInsertedTriples: count, totalDurableInsertedTriples: 0,
  results: asked ? [{ peerId: `peer${CURATOR}`, insertedTriples: count, durableInsertedTriples: 0 }] : [],
});

// Per suite: the script, the graph the outsider must not get, and the outsider.
const SUITES = {
  lu7: { script: 'devnet-test-rfc38-lu7.sh', graph: 'lu7-curated', outsider: 1, passed: /LU-7 devnet API validation: PASS/ },
  e2e: { script: 'devnet-test-rfc38-e2e.sh', graph: 'e2e-curated', outsider: 1, passed: /RFC-38 E2E lifecycle: PASS/ },
  'cross-cg': { script: 'devnet-test-rfc38-cross-cg.sh', graph: 'xcg-B', outsider: MEMBER, passed: /RFC-38 CROSS-CG ISOLATION test: PASS/ },
};

// What a healthy devnet answers; a test puts its own answers in front.
function healthyAnswers({ graph, outsider }) {
  const on = (node, path, answer, extra) => ({ node, path, answer, ...extra });
  return [
    on(outsider, '/api/shared-memory/catchup', catchup(0), { graph, outsider: true }),
    on(MEMBER, '/api/shared-memory/catchup', catchup(10)),
    on(MEMBER, '/api/query', rows({ s: 'urn:lu7pub:1/item0', o: '"Item0"' }), { graph: 'lu7-public' }),
    on(MEMBER, '/api/query', rows(secret('A')), { graph: 'xcg-A' }),
    on(MEMBER, '/api/query', rows(), { graph: 'xcg-B' }),
    on(CURATOR, '/api/query', rows(secret('B')), { graph: 'xcg-B' }),
    ...[1, 2, 3, 4, 5, 6].flatMap(node => [
      on(node, '/api/status', ok({})),
      on(node, '/api/agent/identity', ok({ agentAddress: `0xagent${node}`, peerId: `peer${node}` })),
      on(node, '/api/context-graph/create', ok({ onChainId: '7' })),
    ]),
    on(CURATOR, '/api/kc/7', ok({ merkleRoot: HEX32 })),
    on(CURATOR, '/api/shared-memory/verify-batch', ok({ ok: false, reason: 'root-mismatch' })),
    on(CURATOR, '/api/knowledge-assets/batch-rejections/report', ok({ record: { digest: HEX32 } })),
    on(CURATOR, '/api/attestation/mint', ok({ attestation: { payload: { attesterAddress: AGENT }, signature: '0xab' } })),
    on(outsider, '/api/attestation/verify', [
      ok({ ok: true, signerMatchesAttester: true, leafCheck: 'match' }), ok({ ok: false, leafCheck: 'mismatch' }),
    ]),
  ];
}

// Run bash in a temporary checkout whose nodes give the planned answers.
async function runInCheckout(t, args, answers, { denialLine = true, script } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dkg-rfc38-privacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (path, text, mode) => { writeFileSync(join(root, path), text); if (mode) chmodSync(join(root, path), mode); };
  for (const dir of ['scripts', 'bin', 'packages/core/dist', 'tmp']) mkdirSync(join(root, dir), { recursive: true });
  for (const entry of ['devnet-privacy-helpers.sh', 'devnet-observation-helpers.sh', 'lib', ...script ? [script] : []]) symlinkSync(join(scripts, entry), join(root, 'scripts', entry));
  file('scripts/devnet-publish-helpers.sh', PUBLISH_HELPERS);
  file('packages/core/package.json', '{"type":"module"}');
  file('packages/core/dist/index.js', 'export const hashTripleV10 = () => new Uint8Array(32).fill(1); export const keccak256 = hashTripleV10;');
  file('bin/curl', CURL, 0o755);
  file('bin/sleep', '#!/bin/sh\nexit 0\n', 0o755);
  for (const node of [1, 2, 3, 4, 5, 6]) {
    mkdirSync(join(root, `.devnet/node${node}`), { recursive: true });
    file(`.devnet/node${node}/auth.token`, 'fixture\n');
    file(`.devnet/node${node}/devnet.pid`, String(process.pid));
    file(`.devnet/node${node}/daemon.log`, '');
  }
  file('plan.json', JSON.stringify({ answers, denialLine }));
  const result = await new Promise((resolve, reject) => {
    const child = spawn('bash', args, {
      cwd: root,
      env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, TMPDIR: join(root, 'tmp'), DEVNET_DIR: join(root, '.devnet'), STAND_IN_PLAN: join(root, 'plan.json') },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => { stdout += c; }); child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject); child.on('close', status => resolve({ status, stdout, stderr }));
  });
  return { ...result, output: result.stdout + result.stderr };
}

async function runSuite(t, name, { answers = [], denialLine } = {}) {
  const suite = SUITES[name];
  const result = await runInCheckout(t, [`scripts/${suite.script}`], [...answers, ...healthyAnswers(suite)], { denialLine, script: suite.script });
  return { ...result, passed: suite.passed.test(result.stdout) };
}

// One shared function as a suite calls it, against one answer.
async function runCheck(t, call, path, answer) {
  const result = await runInCheckout(t, ['-euo', 'pipefail', '-c', `source scripts/devnet-privacy-helpers.sh
node_token() { echo fixture; }; node_port() { echo $((9200 + $1)); }
log() { echo "$*"; }; warn() { echo "WARN: $*" >&2; }; fail() { echo "FAIL: $*" >&2; exit 1; }
${call}
echo CHECK_PASSED`], [{ node: 1, path, answer }]);
  return { ...result, passed: result.stdout.includes('CHECK_PASSED') };
}

const outsiderAnswers = (name, answer) => [{ node: SUITES[name].outsider, path: '/api/shared-memory/catchup', graph: SUITES[name].graph, outsider: true, answer }];
const readAnswers = (node, graph, answer) => [{ node, path: '/api/query', graph, answer }];
function assertPassed(result) {
  assert.equal(result.status, 0, result.output);
  assert.ok(result.passed, result.output);
}
function assertFailed(result, message) {
  assert.equal(result.status, 1, result.output);
  assert.ok(!result.passed, result.output);
  assert.match(result.stderr, message);
}

// Answers in which the outsider's catch-up proves nothing about a denial.
const NO_COUNT = [
  ['an error body', { status: 500, body: { error: 'internal error' } }, /FAIL: .*HTTP 500/],
  ['an answer without the count', ok({ ok: true, peersAttempted: 0, results: [] }), /FAIL: .*HTTP 200/],
  ['an empty body', ok(''), /FAIL: .*HTTP 200/],
  ['an error body under HTTP 200', ok({ error: 'internal error' }), /FAIL: .*HTTP 200/],
  ['an error beside a zero count', ok({ error: 'internal error', totalInsertedTriples: 0 }), /FAIL: .*HTTP 200/],
  ['a zero count under an HTTP error', { ...catchup(0), status: 503 }, /FAIL: .*HTTP 503/],
  ['a count that is not a number', catchup('0'), /FAIL: .*HTTP 200/],
  ['a body that is not JSON', ok('<html>'), /FAIL: .*HTTP 200/],
  ['a request that never got an answer', { exit: 7 }, /FAIL: .*HTTP 000/],
];

for (const name of Object.keys(SUITES)) {
  test(`${name} passes when the curator denies the outsider`, async t => {
    const result = await runSuite(t, name);
    assertPassed(result);
    assert.doesNotMatch(result.stderr, /denial|Denied sync request/);
  });

  test(`${name} only warns when the denial is not in the curator's log`, async t => {
    const result = await runSuite(t, name, { answers: outsiderAnswers(name, catchup(0, false)), denialLine: false });
    assertPassed(result);
    assert.match(result.stderr, /WARN: .*(denial|Denied sync request)/);
  });

  test(`${name} fails when the outsider receives private triples`, async t => {
    const result = await runSuite(t, name, { answers: outsiderAnswers(name, catchup(3)) });
    assertFailed(result, /FAIL: .* got 3 .*expected 0/);
  });

  test(`${name} fails when the outsider's catch-up gets an error body`, async t => {
    const [, answer, message] = NO_COUNT[0];
    assertFailed(await runSuite(t, name, { answers: outsiderAnswers(name, answer) }), message);
  });
}

const catchupCheck = (t, answer) => runCheck(t, 'rfc38_outsider_catchup 1 fixture peer outsider', '/api/shared-memory/catchup', answer);
for (const [what, answer, message] of NO_COUNT) test(`an outsider's catch-up is not a denial with ${what}`, async t => {
  assertFailed(await catchupCheck(t, answer), message);
});

test("an outsider's catch-up is a denial with a numeric zero alone", async t => {
  assertPassed(await catchupCheck(t, catchup(0)));
  assertFailed(await catchupCheck(t, catchup(1)), /FAIL: outsider got 1 triples of fixture — expected 0/);
});

const settling = { status: 503, body: { error: 'temporarily unavailable', code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true } };
const MARKER = 'private-content-marker';
// The other retryable 503s of the query route: the store is busy or too slow.
const storeBusy = { status: 503, body: { error: MARKER, code: 'STORE_SCHEDULER_BUSY', retryable: true, outcome: 'not_started' } };
const storeTimeout = { status: 503, body: { error: MARKER, code: 'STORE_OPERATION_TIMEOUT', retryable: true, outcome: 'indeterminate' } };
const RETRYABLE = [['read authority unavailable', settling], ['a busy store', storeBusy], ['a store timeout', storeTimeout]];
// Query answers that are not an observation, whatever rows they carry.
const NO_ROWS = [
  ['an HTTP error', { status: 500, body: { error: MARKER, result: { bindings: [] } } }, /FAIL: .*HTTP 500/],
  ['an error body under HTTP 200', ok({ error: MARKER }), /FAIL: .*HTTP 200/],
  ['an answer without bindings', ok({ result: { note: MARKER } }), /FAIL: .*HTTP 200/],
  ['an empty body', ok(''), /FAIL: .*HTTP 200/],
  ['a body that is not JSON', ok(MARKER), /FAIL: .*HTTP 200/],
  ['a 503 that is not retryable', { status: 503, body: { error: MARKER, code: 'STORE_SCHEDULER_BUSY' } }, /FAIL: .*HTTP 503/],
  ['a 503 that is not JSON', { status: 503, body: MARKER }, /FAIL: .*HTTP 503/],
  ['a retryable body under another status', { status: 500, body: storeBusy.body }, /FAIL: .*HTTP 500/],
];
const readCheck = (t, answer, unavailable = '') => runCheck(t,
  `rfc38_swm_read 1 fixture 'SELECT ?s WHERE { ?s ?p ?o }' s ${unavailable}; echo "rows=$RFC38_ROW_COUNT $RFC38_ROWS"`, '/api/query', answer);
for (const [what, answer, message] of NO_ROWS) test(`a shared-memory read fails with ${what}`, async t => {
  const result = await readCheck(t, answer);
  assertFailed(result, message);
  assert.doesNotMatch(result.output, new RegExp(MARKER));
});

test('a shared-memory read gives the validated rows and their number', async t => {
  const none = await readCheck(t, rows());
  assertPassed(none); assert.match(none.stdout, /^rows=0 \[\]$/m);
  const two = await readCheck(t, rows({ s: 'urn:a' }, { s: 'urn:b' }));
  assertPassed(two); assert.match(two.stdout, /^rows=2 \[\{"s":"urn:a"\},\{"s":"urn:b"\}\]$/m);
});

for (const [what, answer] of RETRYABLE) test(`a shared-memory read asks again after ${what}`, async t => {
  for (const mode of ['', 'warn']) {
    const settled = await readCheck(t, [answer, rows({ s: 'urn:a' })], mode);
    assertPassed(settled); assert.match(settled.stdout, /^rows=1 \[\{"s":"urn:a"\}\]$/m);
    assert.doesNotMatch(settled.output, /WARN/);
  }
  const failed = await readCheck(t, answer);
  assertFailed(failed, /FAIL: .*HTTP 503/);
  const warned = await readCheck(t, answer, 'warn');
  assertPassed(warned); assert.match(warned.stdout, /^rows=0 \[\]$/m); assert.match(warned.stderr, /WARN: .*HTTP 503/);
  for (const { output } of [failed, warned]) assert.doesNotMatch(output, new RegExp(MARKER));
});

test('`warn` lets a read end without rows on nothing but a retryable 503', async t => {
  for (const [, answer, message] of NO_ROWS) assertFailed(await readCheck(t, answer, 'warn'), message);
});

for (const [name, read, node, graph] of [
  ['cross-cg', "the member's read of the other graph", MEMBER, 'xcg-B'],
  ['cross-cg', "the member's read of its own graph", MEMBER, 'xcg-A'],
  ['cross-cg', "the curator's read of the other graph", CURATOR, 'xcg-B'],
  ['lu7', "the member's read of the public graph", MEMBER, 'lu7-public'],
]) test(`${name} fails when ${read} gets an HTTP error`, async t => {
  const [, answer, message] = NO_ROWS[0];
  const result = await runSuite(t, name, { answers: readAnswers(node, graph, answer) });
  assertFailed(result, message);
  assert.doesNotMatch(result.output, new RegExp(MARKER));
});

for (const [name, node, graph] of [['lu7', MEMBER, 'lu7-public'], ['cross-cg', MEMBER, 'xcg-A'], ['cross-cg', MEMBER, 'xcg-B'], ['cross-cg', CURATOR, 'xcg-B']]) {
  test(`${name} passes when node ${node}'s store is busy once during its read of ${graph}`, async t => {
    const good = { 'xcg-A': rows(secret('A')), 'xcg-B': node === CURATOR ? rows(secret('B')) : rows() }[graph] ?? rows({ s: 'urn:a', p: 'urn:p', o: '"x"' });
    assertPassed(await runSuite(t, name, { answers: readAnswers(node, graph, [storeBusy, good]) }));
  });
}

test('cross-cg asks again after the retryable 503 and judges the answer that follows', async t => {
  assertPassed(await runSuite(t, 'cross-cg', { answers: readAnswers(MEMBER, 'xcg-B', [settling, settling, rows()]) }));
  const leaked = await runSuite(t, 'cross-cg', { answers: readAnswers(MEMBER, 'xcg-B', [settling, rows(secret('B'))]) });
  assertFailed(leaked, /PRIVACY LEAK/);
  assert.doesNotMatch(leaked.output, /curator-only-secret-B/);
});

test('cross-cg cannot prove isolation while the 503 stays', async t => {
  for (const [, answer] of RETRYABLE) assertFailed(await runSuite(t, 'cross-cg', { answers: readAnswers(MEMBER, 'xcg-B', answer) }), /FAIL: .*HTTP 503/);
});

test('cross-cg accepts unrelated rows in the member\'s view of the other graph', async t => {
  assertPassed(await runSuite(t, 'cross-cg', { answers: readAnswers(MEMBER, 'xcg-B', rows({ s: 'urn:meta', p: 'urn:p', o: '"x"' })) }));
});

test('cross-cg fails when a row in the member\'s view of the other graph has no object to check', async t => {
  for (const answer of [rows({ s: 'urn:meta' }), rows({ s: 'urn:meta', p: 'urn:p', o: '"x"' }, { s: 'urn:meta', p: 'urn:p' })]) {
    assertFailed(await runSuite(t, 'cross-cg', { answers: readAnswers(MEMBER, 'xcg-B', answer) }), /gave no valid answer to a shared-memory read/);
  }
});

test('cross-cg fails when the curator cannot read its own graph', async t => {
  assertFailed(await runSuite(t, 'cross-cg', { answers: readAnswers(CURATOR, 'xcg-B', rows()) }), /cannot decrypt its OWN CG-B/);
});

// A healthy node can give each of these: while it still admits a new graph, or
// while its store is under load.
for (const [what, answer] of [['is empty', rows()], ...RETRYABLE.map(([why, last]) => [`ends with ${why}`, last])]) {
  test(`a member's read of a graph it may see stays a warning when it ${what}`, async t => {
    const lu7 = await runSuite(t, 'lu7', { answers: readAnswers(MEMBER, 'lu7-public', answer) });
    assertPassed(lu7); assert.match(lu7.stderr, /WARN: expected ≥1 query bindings/);
    const crossCg = await runSuite(t, 'cross-cg', { answers: readAnswers(MEMBER, 'xcg-A', answer) });
    assertPassed(crossCg); assert.match(crossCg.stderr, /WARN: member-A still does NOT see CG-A/);
  });
}
