import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { fetchForStore } from '../qa/blazegraph-tests/namespaces.mjs';
import { chosen, planMachines, testFiles } from '../qa/blazegraph-tests/plan.mjs';
import Report from '../qa/blazegraph-tests/report.mjs';
import { controlBehaves, CONTROLS, GROUP, judge, kindOf, needsAnotherTry, nextList, nightPage, readTry, reasonOf, stateIn, WHOLE_FILE } from '../qa/blazegraph-tests/results.mjs';
import { minutesFor, turnsOf } from '../qa/blazegraph-tests/run.mjs';
import { blazegraphInPlaceOfOxigraph } from '../qa/blazegraph-tests/store-plugin.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const known = JSON.parse(read('scripts/lib/qa/blazegraph-tests/known.json'));
const A = 'packages/query/test/a.test.ts';
const B = 'packages/storage/test/b.test.ts';
const list = (red = {}, skip = {}) => ({ why: { clock: 'Moves time.' }, skip, red });
/** A try with these red cases, and with these others that passed or were skipped. */
const tried = (red = {}, passed = [], skipped = []) => ({ cases: 10, red, passed, skipped, seconds: 1 });

test('every entry of the list has a group that there is, and the beginning of its reason', () => {
  const files = Object.keys(known.red);
  assert.ok(files.length > 0);
  for (const file of files) {
    const cases = Object.entries(known.red[file]).flatMap(([why, own]) => { assert.ok(known.why[why], `${file}: ${why}`); assert.ok(Object.keys(own).length, file); return Object.entries(own); });
    assert.equal(new Set(cases.map(([name]) => name)).size, cases.length, `${file} has a case twice`);
    for (const [name, kinds] of cases) for (const kind of [kinds].flat()) {
      assert.equal(kind, kindOf(kind), `${file}: ${name}`);
      // A shorter beginning, such as `expected`, would also cover what fails for another reason.
      assert.ok(kind === 'no text' || kind.length >= 15, `${file}: ${name}: ${kind}`);
    }
  }
  assert.deepEqual(files, [...files].sort());
  assert.ok(Number.isInteger(known.withStore));
  // What is left out does not run, so it cannot be red either.
  const running = new Set(chosen(new Map(files.map((file) => [file, 'vitest.config.ts'])), 'all', known.skip));
  for (const file of files) assert.ok(running.has(file), `${file} is on the list and left out`);
});

test('a file runs with the config that starts no chain where it can, and of some packages only what names a store', (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'dkg-blazegraph-tests-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, text] of [['one', 'new OxigraphStore()'], ['two', 'render(<Page />)'], ['three', "await DKGAgent.create({ name: 'x' })"], ['four', 'new OxigraphWorkerStore()']]) {
    fs.mkdirSync(path.join(dir, 'packages/node-ui/test'), { recursive: true });
    fs.writeFileSync(path.join(dir, `packages/node-ui/test/${file}.test.ts`), text);
  }
  const files = testFiles({
    root: dir,
    configs: (name) => (name === 'agent' ? ['vitest.config.ts', 'vitest.unit.config.ts', 'vitest.blazegraph.config.ts'] : name === 'node-ui' ? ['vitest.config.ts'] : []),
    listFiles: (name, config) => (name === 'node-ui' ? ['test/one.test.ts', 'test/two.test.ts', 'test/three.test.ts', 'test/four.test.ts']
      : config === 'vitest.unit.config.ts' ? ['test/unit.test.ts'] : ['test/chain.test.ts', 'test/unit.test.ts']),
  });
  assert.deepEqual(Object.fromEntries(files), {
    'packages/agent/test/unit.test.ts': 'vitest.unit.config.ts', 'packages/agent/test/chain.test.ts': 'vitest.config.ts',
    'packages/node-ui/test/one.test.ts': 'vitest.config.ts', 'packages/node-ui/test/three.test.ts': 'vitest.config.ts',
    'packages/node-ui/test/four.test.ts': 'vitest.config.ts',
  });
});

test('all leaves out what the list says, and a file that is named itself runs anyway', () => {
  const files = new Map([A, B, 'packages/storage/test/oxigraph-file.test.ts', 'packages/storage/test/deep/oxigraph-x.test.ts'].map((file) => [file, 'vitest.config.ts']));
  const skip = { 'packages/storage/test/oxigraph-*.test.ts': 'Tests of the built-in store itself.' };
  const rest = [A, B, 'packages/storage/test/deep/oxigraph-x.test.ts'];
  assert.deepEqual(chosen(files, 'all', skip), rest);
  assert.deepEqual(chosen(files, '', skip), rest);
  assert.deepEqual(chosen(files, './packages/storage/test/', skip), rest.slice(1));
  assert.deepEqual(chosen(files, `packages/storage/test/oxigraph-file.test.ts ${A} ${A}`, skip), ['packages/storage/test/oxigraph-file.test.ts', A]);
  assert.throws(() => chosen(files, 'packages/storage/tes', skip), /No test file that runs here: packages\/storage\/tes$/);
});

test('every file gets one machine, and the long ones are shared out first', () => {
  const files = Array.from({ length: 23 }, (_, index) => `packages/query/test/${String(index).padStart(2, '0')}.test.ts`);
  const configs = new Map(files.map((file) => [file, 'vitest.config.ts']));
  const machines = planMachines(files, configs, { [files[3]]: 900, [files[7]]: 800, [files[9]]: 20 }, 3, '22');
  assert.deepEqual(machines.map(({ machine }) => machine), [1, 2, 3]);
  assert.deepEqual(machines.flatMap((one) => one.files.map(({ file }) => file)).sort(), files);
  assert.deepEqual(machines[0].files, [{ file: files[3], config: 'vitest.config.ts', seconds: 900 }]);
  assert.deepEqual(machines[1].files.map(({ file }) => file), [files[7]]);
  assert.ok(machines.every(({ node }) => node === '22'));
  assert.equal(planMachines(files.slice(0, 2), configs, {}, 20).length, 2);
  for (const count of [0, 41, 1.5, Number.NaN]) assert.throws(() => planMachines(files, configs, {}, count), /from 1 to 40/);
});

test('the files that need a newer Node get machines with the one that CI uses for them', () => {
  const some = (name, count) => Array.from({ length: count }, (_, index) => `packages/${name}/test/${index}.test.ts`);
  const nodes = (files, count) => {
    const machines = planMachines(files, new Map(), {}, count, '22');
    assert.deepEqual(machines.flatMap((one) => one.files.map(({ file }) => file)).sort(), [...files].sort());
    for (const { node, files: own } of machines) assert.ok(own.every(({ file }) => file.startsWith('packages/cli/') === (node !== '22')));
    return machines.map(({ node }) => node);
  };
  const { jobs: ci } = parse(read('.github/workflows/ci.yml'));
  const newer = ci['bura-cli'].steps.find(({ uses }) => uses?.startsWith('actions/setup-node@')).with['node-version'];
  assert.deepEqual(nodes([...some('agent', 30), ...some('cli', 10)], 4), ['22', '22', '22', newer]);
  // Never without a machine of its kind, also when only one was asked for.
  assert.deepEqual(nodes([...some('agent', 30), ...some('cli', 1)], 4), ['22', '22', '22', newer]);
  assert.deepEqual(nodes([...some('agent', 1), ...some('cli', 30)], 1), ['22', newer]);
  assert.deepEqual(nodes(some('cli', 3), 2), [newer, newer]);
});

test('files with the same config share a process, and a long one runs alone at the end', () => {
  const file = (name, config, seconds = 5) => ({ file: `packages/${name}.test.ts`, config, seconds });
  const unit = Array.from({ length: 12 }, (_, index) => file(`agent/test/u${index}`, 'vitest.unit.config.ts'));
  const turns = turnsOf([file('agent/test/longest', 'vitest.config.ts', 900), ...unit, file('agent/test/long', 'vitest.config.ts', 120), file('agent/test/chain', 'vitest.config.ts'), file('query/test/q', 'vitest.config.ts')]);
  assert.deepEqual(turns.map((turn) => turn.map((one) => one.file.replace(/^packages\/|\.test\.ts$/g, ''))), [
    unit.slice(0, 10).map((_, index) => `agent/test/u${index}`), ['agent/test/u10', 'agent/test/u11'], ['agent/test/chain'], ['query/test/q'], ['agent/test/long'], ['agent/test/longest'],
  ]);
  assert.deepEqual([[file('a/test/a', '', 5)], [file('a/test/a', '', 600)], [file('a/test/a', '', 1740)]].map(minutesFor), [10, 30, 45]);
});

test('the store asks its server itself, whatever a test puts in the place of fetch', async (t) => {
  const plugin = blazegraphInPlaceOfOxigraph();
  const source = '// SPDX\nconst answer = await fetch(url);\n';
  assert.match(plugin.transform(source, '/x/packages/storage/src/adapters/blazegraph.ts').code, /^import \{ fetchForStore as fetch \} from "[^"]+namespaces\.mjs"; \/\/ SPDX\nconst answer/);
  assert.equal(plugin.transform('export const prefetch = 1;', '/x/packages/storage/src/adapters/blazegraph.ts'), null);
  assert.equal(plugin.transform(source, '/x/packages/storage/src/blazegraph-namespace-manager.ts'), null);
  // The reader of long answers gives the event loop a turn now and then. It has to be there under this name.
  const reader = 'packages/storage/src/sparql-tsv-query-result.ts';
  assert.match(read(reader), /\bsetImmediate\(/);
  assert.match(plugin.transform(read(reader), `/x/${reader}`).code, /^import \{ nextTurn as setImmediate \} from "[^"]+namespaces\.mjs"; /);

  const asked = [];
  const key = Symbol.for('blazegraph-tests-node');
  const before = globalThis[key];
  globalThis[key] = { AbortController, AbortSignal, fetch: async (url, init) => { asked.push(init?.signal); return 'the server'; } };
  t.after(() => { globalThis[key] = before; });
  t.mock.method(globalThis, 'fetch', async () => 'the test');
  const ours = 'http://127.0.0.1:9999/bigdata/namespace/blazegraph-tests-01234567-89ab-cdef-0123-456789abcdef/sparql';
  assert.equal(await fetchForStore(ours), 'the server');
  assert.equal(await fetchForStore(`${ours}?cancelQuery&queryId=1`), 'the server');
  assert.equal(await fetchForStore('http://127.0.0.1:9999/bigdata/namespace/kb/sparql'), 'the test');
  assert.equal(await fetchForStore('/api/query'), 'the test');

  // The namespace whose address the file was given: a test puts its own fetch in front of that server on purpose.
  const given = ours.replace('01234567', '76543210');
  const address = process.env.BLAZEGRAPH_TEST_URL;
  t.after(() => { if (address === undefined) delete process.env.BLAZEGRAPH_TEST_URL; else process.env.BLAZEGRAPH_TEST_URL = address; });
  process.env.BLAZEGRAPH_TEST_URL = given;
  assert.deepEqual([await fetchForStore(given), await fetchForStore(ours)], ['the test', 'the server']);

  // A browser environment has a signal of its own, which Node's fetch refuses.
  const foreign = Object.assign(new EventTarget(), { aborted: false, reason: undefined });
  await fetchForStore(ours, { signal: foreign });
  const signal = asked.at(-1);
  assert.ok(signal instanceof AbortSignal && !signal.aborted);
  foreign.reason = 'too late';
  foreign.dispatchEvent(new Event('abort'));
  assert.deepEqual([signal.aborted, signal.reason], [true, 'too late']);
});

test('a reason is one line, without what the server wrote', () => {
  assert.equal(reasonOf('Error: Blazegraph insert failed (500): ERROR: a long answer\n    at insert (x.ts:1:1)'), 'Error: Blazegraph insert failed (500)');
  assert.equal(reasonOf('\n  AssertionError: expected 1 to be 2 // Object.is equality\n    at x'), 'AssertionError: expected 1 to be 2 // Object.is equality');
  assert.equal(reasonOf(undefined), '');
  assert.equal(reasonOf('x'.repeat(900)).length, 240);
  assert.equal(kindOf('Error: 12 rows of 0xAb12 in 1.5 s, id 0123abcdef'), '# rows of # in # s, id #');
  assert.equal(kindOf('AssertionError: expected 1 to be +0 // Object.is equality'), 'expected # to be +# // Object.is equality');
  assert.equal(kindOf('TypeError: Blazegraph insert failed (500)'), 'TypeError: Blazegraph insert failed (500)');
  assert.equal(kindOf(`Error: ${'long '.repeat(40)}`), 'long '.repeat(12).trim());
  assert.equal(kindOf('Error: '), 'no text');
});

test('the reporter notes every case with what it says, and what failed outside of the cases', (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'dkg-blazegraph-report-'));
  const before = process.env.BLAZEGRAPH_TESTS_REPORT;
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); if (before === undefined) delete process.env.BLAZEGRAPH_TESTS_REPORT; else process.env.BLAZEGRAPH_TESTS_REPORT = before; });
  process.env.BLAZEGRAPH_TESTS_REPORT = path.join(dir, 'report.json');
  const failed = { name: 'AssertionError', message: 'no\nmore', diff: '- 0 rows' };
  const module = {
    moduleId: '/x/a.test.ts', state: () => 'failed', diagnostic: () => ({ duration: 2_460 }), errors: () => [{ message: 'cannot load' }],
    children: {
      * allTests() { yield { fullName: 'group > a', result: () => ({ state: 'passed' }) }; yield { fullName: 'group > b', result: () => ({ state: 'failed', errors: [failed, { message: 'nor after it' }] }) }; },
      * allSuites() { yield { fullName: 'group', errors: () => [] }; yield { fullName: 'other', errors: () => [failed] }; },
    },
  };
  new Report().onTestRunEnd([module], [{ name: 'Error', message: 'late', VITEST_TEST_PATH: '/x/a.test.ts' }, { message: 'nobody knows where' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(process.env.BLAZEGRAPH_TESTS_REPORT, 'utf8')), { '/x/a.test.ts': {
    state: 'failed', seconds: 2.5, cases: [{ name: 'group > a', state: 'passed' }, { name: 'group > b', state: 'failed', message: 'AssertionError: no\nmore\n- 0 rows\nError: nor after it' }],
    errors: ['Error: cannot load'], groups: [{ name: 'other', errors: ['AssertionError: no\nmore\n- 0 rows'] }], strays: ['Error: late', 'Error: nobody knows where'],
  } });
  // An error without a file goes to the first of several.
  const quiet = (moduleId) => ({ moduleId, state: () => 'passed', diagnostic: () => ({ duration: 0 }), errors: () => [], children: { allTests: () => [], allSuites: () => [] } });
  new Report().onTestRunEnd([quiet('/x/a'), quiet('/x/b')], [{ message: 'lost' }]);
  const { '/x/a': one, '/x/b': other } = JSON.parse(fs.readFileSync(process.env.BLAZEGRAPH_TESTS_REPORT, 'utf8'));
  assert.deepEqual([one.strays, other.strays], [['Here or in a file that ran beside this one: Error: lost'], []]);
});

test('the control has to see its one failure on Blazegraph, which found nothing there, and none on Oxigraph', () => {
  const failing = { name: 'HAS TO FAIL on Blazegraph: finds two graphs', state: 'failed', message: 'AssertionError: expected [] to deeply equal [ …(2) ]' };
  const passing = ['a', 'b', 'c', 'e', 'f'].map((name) => ({ name, state: 'passed' }));
  assert.equal(controlBehaves([...passing, failing], 'blazegraph'), true);
  for (const cases of [[], passing, [failing], [...passing, { ...failing, name: 'finds two graphs' }], [...passing, { name: 'd', state: 'passed' }], [...passing, { name: 'd', state: 'passed' }, failing], [...passing, failing, failing],
    [...passing, { ...failing, state: 'passed' }], [...passing, { ...failing, message: 'Error: fetch failed' }], [...passing.slice(1), { name: 'a', state: 'skipped' }, failing], [...passing.slice(1), failing, failing]]) {
    assert.equal(controlBehaves(cases, 'blazegraph'), false, JSON.stringify(cases));
  }
  const found = { ...failing, state: 'passed' };
  assert.equal(controlBehaves([...passing, found], 'oxigraph'), true);
  for (const cases of [[], passing, [...passing, failing], [...passing, { ...found, state: 'skipped' }], [...passing.slice(1), { name: 'a', state: 'failed', message: "Error: expected 'blazegraph'" }, found]]) {
    assert.equal(controlBehaves(cases, 'oxigraph'), false, JSON.stringify(cases));
  }
  const folder = 'scripts/lib/qa/blazegraph-tests';
  const names = fs.readdirSync(path.join(root, folder)).filter((file) => file.endsWith('.control.mjs'))
    .flatMap((file) => [...read(`${folder}/${file}`).matchAll(/^it\('([^']+)'/gm)].map(([, name]) => name));
  assert.deepEqual([names.length, names.filter((name) => name.startsWith('HAS TO FAIL')).length], [CONTROLS, 1]);
});

test('one try is read from what the reporter noted', () => {
  const one = (name, state, message) => ({ name, state, message });
  const report = { state: 'failed', seconds: 2.5, cases: [one('a', 'passed'), one('b', 'failed', 'Error: no\n at x'), one('b', 'failed', 'Error: also'), one('c', 'skipped')], errors: [], groups: [], strays: [] };
  const { texts, ...rest } = readTry(report);
  assert.deepEqual(rest, { cases: 3, red: { b: 'Error: no', 'b (2)': 'Error: also' }, passed: ['a'], skipped: ['c'], seconds: 2.5 });
  assert.deepEqual(Object.keys(texts), Object.keys(rest.red));
  // What follows the first line isn't kept, but it tells two failures apart.
  const [zero, again, two] = ['0 rows', '0 rows', '2 rows'].map((text) => readTry({ ...report, cases: [], errors: [`Error: two lists\n${text}`] }));
  assert.deepEqual([zero.red, two.red], [{ [WHOLE_FILE]: 'Error: two lists' }, zero.red]);
  assert.deepEqual([zero.texts[WHOLE_FILE] === again.texts[WHOLE_FILE], zero.texts[WHOLE_FILE] === two.texts[WHOLE_FILE]], [true, false]);
  assert.doesNotMatch(JSON.stringify(two), /2 rows/);
  // So does a second error: of a case (the reporter puts all of them into one text), of a group and of the file.
  for (const [name, withErrors] of [[WHOLE_FILE, (errors) => ({ errors })], [`g${GROUP}`, (errors) => ({ groups: [{ name: 'g', errors }] })]]) {
    const [alone, second] = [['Error: no'], ['Error: no', 'Error: nor after it']].map((errors) => readTry({ ...report, cases: [], ...withErrors(errors) }));
    assert.deepEqual([alone.red, second.red, alone.texts[name] === second.texts[name]], [{ [name]: 'Error: no' }, { [name]: 'Error: no' }, false]);
  }
  assert.deepEqual(readTry({ ...report, cases: [], errors: ['Error: cannot load'] }).red, { [WHOLE_FILE]: 'Error: cannot load' });
  assert.deepEqual(readTry({ ...report, cases: [one('g > a', 'skipped')], groups: [{ name: 'g', errors: ['Error: no server'] }] }).red, { [`g${GROUP}`]: 'Error: no server' });
  assert.deepEqual(readTry({ ...report, strays: ['Error: late 1', 'Error: late 1'] }).strays, ['Error: late 1']);
  // The process ended before its cases did: that is no result, however many of them were green.
  assert.equal(readTry({ ...report, cases: [one('a', 'passed'), one('b', 'pending')] }), undefined);
  assert.equal(readTry({ ...report, state: 'queued', cases: [] }), undefined);
});

test('what a try shows of a case, a group and the file', () => {
  const states = (result, ...names) => names.map((name) => stateIn(result, name));
  const some = tried({ a: 'no', 'g > a': 'no', [`h${GROUP}`]: 'no' }, ['b', 'i > a'], ['c', 'h > a', 'j > a']);
  assert.deepEqual(states(some, 'a', 'b', 'c', 'd', 'h > a'), ['red', 'passed', 'skipped', 'gone', 'blocked']);
  // A group has passed when one of its cases got to run, also when that one failed.
  assert.deepEqual(states(some, ...['g', 'h', 'i', 'j', 'k'].map((name) => `${name}${GROUP}`), WHOLE_FILE), ['passed', 'red', 'passed', 'skipped', 'gone', 'passed']);
  // Only the clean-up of its group failed. And the group `h` says nothing about one whose name begins like it.
  assert.deepEqual(states(tried({ [`h${GROUP}`]: 'late' }, ['h > a']), 'h > a', 'h > b', 'h 2 > a'), ['passed', 'blocked', 'gone']);
  assert.deepEqual(states(tried({ [WHOLE_FILE]: 'no' }), 'a', `h${GROUP}`, WHOLE_FILE), ['blocked', 'blocked', 'red']);
});

test('a red case is new when it is not on the list for that reason, stays red, and is not red with that text on Oxigraph', () => {
  const first = tried({ a: 'one 1', b: 'two', c: 'three 1', d: 'four' });
  const file = { first, second: tried({ a: 'one 2', b: 'later', c: 'three 1' }, ['d']), oxigraph: tried({ c: 'three 1' }, ['a', 'b']) };
  const nothing = { fresh: [], known: [], green: [], once: [], everywhere: [], strays: [] };
  assert.deepEqual(judge(A, file, list({ [A]: { clock: { a: 'one #', gone: 'x' } } })), {
    ...nothing, fresh: [{ name: 'b', reason: 'later' }], known: [{ name: 'a', why: 'clock', reason: 'one 1' }], green: [{ name: 'gone', why: 'clock' }],
    once: [{ name: 'd', reason: 'four' }], everywhere: [{ name: 'c', reason: 'three 1' }],
  });
  const names = (record) => judge(A, record, list()).fresh.map(({ name }) => name);
  // The time can be over before every try was made. The page says so.
  const without = (record) => judge(A, record, list()).fresh.map((one) => one.without);
  assert.deepEqual([without({ first: tried({ a: 'one' }) }), without({ first: tried({ a: 'one' }), second: tried({ a: 'one' }) })], [['a second try and a try on Oxigraph'], ['a try on Oxigraph']]);
  // A try without a result excuses nothing, and neither does one in which the file did not even load.
  assert.deepEqual(names({ first }), ['a', 'b', 'c', 'd']);
  assert.deepEqual(names({ first, second: tried({ [WHOLE_FILE]: 'no' }) }), ['a', 'b', 'c', 'd']);
  assert.deepEqual(names({ first: tried({ 'g > a': 'no' }), second: tried({ [`g${GROUP}`]: 'no' }) }), ['g > a']);
  // A case that is skipped in the second try, or not there under its name, has not recovered, and Oxigraph proves nothing then either.
  for (const other of [tried({}, [], ['a']), tried()]) {
    assert.deepEqual([names({ first: tried({ a: 'one' }), second: other }), without({ first: tried({ a: 'one' }), second: other, oxigraph: other })], [['a'], ['a second try and a try on Oxigraph']]);
  }
  // Not even when Oxigraph shows the same as the first try.
  for (const second of [undefined, tried({ [WHOLE_FILE]: 'no' }), tried({}, [], ['a']), tried()]) {
    const { fresh, everywhere } = judge(A, { first: tried({ a: 'one' }), second, oxigraph: tried({ a: 'one' }) }, list());
    assert.deepEqual([fresh, everywhere], [[{ name: 'a', reason: 'one', without: 'a second try' }], []]);
  }
  // It was skipped first, or not there under its name, so that try doesn't say that it is green.
  for (const skipped of [['a'], []]) {
    const unseen = { first: tried({ b: 'two' }, [], skipped), second: tried({ a: 'one' }, ['b']) };
    assert.deepEqual([names(unseen), without(unseen)], [['a'], ['a second try and a try on Oxigraph']]);
  }
  // It passed, and only the clean-up of its group failed after it.
  assert.deepEqual(names({ first: tried({ 'g > a': 'no', [`g${GROUP}`]: 'late' }), second: tried({ [`g${GROUP}`]: 'late' }, ['g > a']) }), [`g${GROUP}`]);
  // Its group failed first, so it is red now for the first time that it runs. The group itself has recovered.
  const late = judge(A, { first: tried({ [`g${GROUP}`]: 'no' }), second: tried({ 'g > a': 'one' }), oxigraph: tried({}, ['g > a']) }, list());
  assert.deepEqual([late.fresh, late.once], [[{ name: 'g > a', reason: 'one', without: 'a second try' }], [{ name: `g${GROUP}`, reason: 'no' }]]);
  // A case that is only red in the second try is on the page, too.
  assert.deepEqual(judge(A, { first: tried({ a: 'one' }, ['b']), second: tried({ b: 'two' }, ['a']) }, list()).once, [{ name: 'a', reason: 'one' }, { name: 'b', reason: 'two' }]);
  // What fails there with another text, or like only one of the two tries, excuses nothing. A number can be the wrong
  // answer itself: 0 rows here and 2 there. The page shows that text.
  for (const [second, there, reason = second] of [['one 1', 'late'], ['one 1', 'one 2'], ['one 2', 'one 1'], ['late', 'late', 'one 1']]) {
    const record = { first: tried({ a: 'one 1' }), second: tried({ a: second }), oxigraph: tried({ a: there }) };
    assert.deepEqual(judge(A, record, list()), { ...nothing, fresh: [{ name: 'a', reason, there }] });
  }
  // The first line can be the same, and the wrong answer stands behind it.
  const [zero, two] = ['0 rows', '2 rows'].map((text) => ({ ...tried({ a: 'two lists' }), texts: { a: text } }));
  for (const [one, other] of [[zero, zero], [zero, two], [two, zero]]) {
    assert.deepEqual(judge(A, { first: one, second: other, oxigraph: two }, list()), { ...nothing, fresh: [{ name: 'a', reason: 'two lists', there: 'two lists' }] });
  }
  assert.deepEqual(judge(A, { first: two, second: two, oxigraph: two }, list()), { ...nothing, everywhere: [{ name: 'a', reason: 'two lists' }] });
  // On Oxigraph the case itself has to fail. When its file or its group did not get that far, nothing is compared.
  for (const blocked of [{ [WHOLE_FILE]: 'no' }, { [`g${GROUP}`]: 'no' }]) {
    const both = tried({ 'g > a': 'one' });
    assert.deepEqual(judge(A, { first: both, second: both, oxigraph: tried(blocked) }, list()).fresh, [{ name: 'g > a', reason: 'one', without: 'a try on Oxigraph' }]);
    const same = tried(blocked);
    assert.deepEqual(judge(A, { first: same, second: same, oxigraph: same }, list()), { ...nothing, everywhere: [{ name: Object.keys(blocked)[0], reason: 'no' }] });
  }
  assert.equal(judge(A, {}, list()).missing, true);
  assert.deepEqual(judge(A, { first: { ...tried(), strays: ['Error: late'] } }, list()), { ...nothing, strays: [{ name: 'outside of its cases', reason: 'Error: late' }] });
  // Also one that only comes in the second try. What happens on Oxigraph isn't about Blazegraph.
  const strays = (...own) => ({ ...tried(), strays: own });
  const { strays: shown } = judge(A, { first: strays('Error: late'), second: strays('Error: late', 'Error: lost'), oxigraph: strays('Error: there') }, list());
  assert.deepEqual(shown.map(({ reason }) => reason), ['Error: late', 'Error: lost']);
  const names1 = list({ [A]: { clock: { a: ['one #', 'two'] } } });
  assert.deepEqual([needsAnotherTry(first, list(), A), needsAnotherTry(tried({ a: 'one 7' }), names1, A), needsAnotherTry(tried({ a: 'two' }), names1, A), needsAnotherTry(tried(), list(), A)], [true, false, false, false]);
});

test('a case on the list that is red for another reason is new again', () => {
  const names = list({ [A]: { clock: { a: 'one #' } } });
  const other = tried({ a: 'an error' });
  assert.equal(needsAnotherTry(other, names, A), true);
  assert.deepEqual(judge(A, { first: other, second: other, oxigraph: tried({}, ['a']) }, names).fresh, [{ name: 'a', reason: 'an error', listed: 'one #' }]);
  const { known: usual, once } = judge(A, { first: other, second: tried({ a: 'one 3' }) }, names);
  assert.deepEqual([usual, once], [[{ name: 'a', why: 'clock', reason: 'one 3' }], [{ name: 'a', reason: 'an error', listed: 'one #' }]]);
  // It fails as usual first, and for another reason in the try that was made for another case: the page shows both.
  assert.deepEqual(judge(A, { first: tried({ a: 'one 3' }), second: other }, names).once, [{ name: 'a', reason: 'an error', listed: 'one #' }]);
  // The list may hold a shorter beginning, when the text goes on differently from night to night.
  assert.deepEqual(judge(A, { first: tried({ a: 'one 3 is late' }) }, names).fresh, []);
  // A case that didn't get to run isn't green.
  assert.deepEqual(judge(A, { first: tried({ [WHOLE_FILE]: 'no' }) }, names).green, []);
  assert.deepEqual(judge(A, { first: tried({}, [], ['a']) }, names).green, []);
  assert.deepEqual(judge(A, { first: tried({ b: 'no' }, ['a']), second: tried({ [WHOLE_FILE]: 'no' }) }, names).green, []);
  assert.deepEqual(judge(A, { first: tried({ b: 'no' }, ['a']), second: tried({ a: 'one 3' }, ['b']) }, names).green, []);
});

const plan = [{ machine: 1, files: [{ file: A }] }, { machine: 2, files: [{ file: B }] }];
const page = (machines, names = list(), more = {}) => nightPage({ commit: 'abc', image: 'server:1@sha256:0', plan, machines, known: names, ...more });
const good = [{ machine: 1, control: true, files: { [A]: { first: tried(), namespaces: 3 } } }, { machine: 2, control: true, files: { [B]: { first: { ...tried(), cases: 1 }, namespaces: 0 } } }];

test('a night without anything new passes', () => {
  const { text, problems } = page(good, list({}, { 'packages/storage/test/oxigraph-*.test.ts': '' }));
  assert.deepEqual(problems, []);
  assert.match(text, /Commit abc, server:1\. 11 cases ran in 2 files, 1 of which opened a store\. 0 cases were skipped\. The list says which files are left out, and why\./);
  assert.doesNotMatch(text, /Every case skipped/);
  // A file in which nothing runs any more is no problem, but it is on the page.
  const idle = page([good[0], { machine: 2, control: true, files: { [B]: { first: { ...tried({}, [], ['a', 'b']), cases: 0 } } } }]);
  assert.deepEqual(idle.problems, []);
  assert.match(idle.text, /2 cases were skipped\.[^]*## Every case skipped: 1\n[^#]*- `packages\/storage\/test\/b\.test\.ts`\n/);
  assert.match(text, /✅ No new case failed\./);
  assert.doesNotMatch(text, /outside of the cases/);
  const late = { [A]: { first: { ...tried(), strays: ['Error: late'] } } };
  assert.match(page([{ machine: 1, control: true, files: late }, good[1]]).text, /⚠️ 1 error outside of the cases, see below\./);
});

test('a night tells what is new, what did not run, and which machine is missing', () => {
  const red = { [A]: { first: tried({ 'shows <b>|x|</b>': 'Error: `no`' }), namespaces: 1 } };
  assert.deepEqual(page([{ machine: 1, control: true, files: red }, good[1]]).problems, ["1 case failed on Blazegraph and isn't on the list."]);
  assert.ok(page([{ machine: 1, control: true, files: red }, good[1]]).text.includes('  - shows \\<b\\>\\|x\\|\\</b\\>: Error: \\`no\\`'));
  assert.deepEqual(page([good[0]]).problems, ['Machine 2 left no results (1 file).']);
  assert.deepEqual(page([good[0], { machine: 2, control: true, files: { [B]: {} } }]).problems, ['1 file did not finish.']);
  assert.deepEqual(page([good[0], { machine: 2, control: false, files: {} }]).problems, ['The control test of machine 2 did not behave as it should, so nothing ran there.']);
});

test('a night tells when a file ran with neither store, when fewer files open one, and which files are gone', () => {
  const broken = { ...tried({ [WHOLE_FILE]: 'Error: no module' }), cases: 0 };
  const files = { [A]: { first: broken, second: broken, oxigraph: broken, namespaces: 0 } };
  assert.deepEqual(page([{ machine: 1, control: true, files }, good[1]]).problems, ['1 file did not run as a whole with either store.']);
  const names = { ...list({ [A]: { clock: { a: 'one' } } }), withStore: 3 };
  assert.deepEqual(page(good, names).problems, []);
  assert.deepEqual(page(good, names, { all: true }).problems, ['Only 1 files opened a store, and it was 3 when the list was made.']);
  assert.match(page(good, list(), { gone: ['packages/query/test/old.test.ts'] }).text, /not red: 1\n[^#]*- `packages\/query\/test\/old\.test\.ts`\n {2}- This file is gone\./);
  const red = { [A]: { first: tried({ a: 'an error' }), namespaces: 1 } };
  assert.match(page([{ machine: 1, control: true, files: red }, good[1]], names).text, / {2}- a: an error \(on the list for another reason: one\) \(no result from a second try and a try on Oxigraph\)/);
  const differs = { [A]: { first: red[A].first, second: red[A].first, oxigraph: tried({ a: 'late' }), namespaces: 1 } };
  assert.match(page([{ machine: 1, control: true, files: differs }, good[1]]).text, / {2}- a: an error \(on Oxigraph: late\)\n/);
  differs[A].oxigraph = { ...red[A].first, texts: { a: 'of another text' } };
  assert.match(page([{ machine: 1, control: true, files: differs }, good[1]]).text, / {2}- a: an error \(on Oxigraph the text only begins like this\)\n/);
});

test('the next list takes the new cases with their reasons and drops those that are not red any more', () => {
  const before = list({ [A]: { clock: { a: 'one', gone: 'x', left: 'w', other: 'y' } }, [B]: { clock: { b: 'z' } } });
  const first = tried({ a: 'one', c: 'seen 3 times', other: 'an error' }, [], ['left']);
  const judged = new Map([[A, judge(A, { first }, before)], [B, judge(B, { first: tried({}, ['b']) }, before)]]);
  // One that was skipped stays on the list.
  assert.deepEqual(nextList(before, judged).red, { [A]: { clock: { a: 'one', left: 'w' }, open: { c: 'seen # times', other: ['y', 'an error'] } } });
  assert.deepEqual(Object.keys(before.red[A].clock), ['a', 'gone', 'left', 'other']);
});

test('the commands of the guide plan some files or all, and write what there is', (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'dkg-blazegraph-commands-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const inside = (file) => path.join(dir, file);
  const written = (file) => JSON.parse(fs.readFileSync(inside(file), 'utf8'));
  // In the place of Vitest, which lists the test files of a package.
  fs.writeFileSync(inside('pnpm'), `#!${process.execPath}
console.log(JSON.stringify(require('node:fs').readdirSync('test').filter((file) => file.endsWith('.test.ts')).map((file) => ({ file: 'test/' + file }))));`, { mode: 0o755 });
  const command = (expected, env, name, ...files) => {
    const { status, stderr } = spawnSync(process.execPath, [path.join(root, 'scripts/blazegraph-tests.mjs'), name, ...files.map(inside)],
      { encoding: 'utf8', env: { PATH: `${dir}${path.delimiter}${process.env.PATH}`, ...env } });
    assert.equal(status, expected, stderr);
  };
  const plan = (env) => { command(0, { MACHINES: '1', ...env }, 'plan', 'plan.json'); return written('plan.json'); };
  assert.deepEqual([plan({}).all, plan({ FILES: ' all ' }).all], [true, true]);

  const file = 'packages/query/test/graph-list-reads.test.ts';
  const { id, all, machines } = plan({ FILES: file });
  assert.deepEqual([all, machines.map(({ files }) => files.map((one) => one.file))], [false, [[file]]]);
  fs.mkdirSync(inside('result'));
  const found = (from, files) => fs.writeFileSync(inside('result/machine-1.json'), JSON.stringify({ plan: from, machine: 1, control: true, files }));
  const ended = { first: { ...tried({}, ['x']), seconds: 20 }, namespaces: 1 };
  const summary = (expected) => {
    fs.rmSync(inside('page'), { recursive: true, force: true });
    command(expected, {}, 'summary', 'plan.json', 'result', 'page');
    // The last file that it writes.
    assert.match(fs.readFileSync(inside('page/blazegraph-tests.md'), 'utf8'), /^# All test files on Blazegraph/);
    return written('page/results.json').problems;
  };
  found(id, { [file]: ended });
  assert.deepEqual([summary(0), written('page/known.json').withStore], [[], known.withStore]);
  // Only a plan with all files misses the stores of the others.
  fs.writeFileSync(inside('plan.json'), JSON.stringify({ id, all: true, machines }));
  assert.deepEqual([summary(1).length, written('page/known.json').withStore], [1, 1]);
  // A file that did not end has no time.
  const late = plan({ FILES: `${file} packages/query/test/query-engine.test.ts` });
  found(late.id, { [file]: ended, 'packages/query/test/query-engine.test.ts': {} });
  assert.deepEqual([summary(1), written('page/seconds.json')], [['1 file did not finish.'], { [file]: 20 }]);
  // What is left in the folder from an earlier plan doesn't count.
  plan({ FILES: file });
  assert.deepEqual(summary(1), ['Machine 1 left no results (1 file).']);
});

test('the nightly starts all files, only warns, and waits longer than all of it can take', () => {
  const { on: started, jobs } = parse(read('.github/workflows/blazegraph-tests.yml'));
  const { jobs: ci } = parse(read('.github/workflows/ci.yml'));
  assert.deepEqual(ci['nightly-blazegraph'].with, { advisory: true });
  // What it doesn't say comes from here. Started by hand, a run can also fail.
  const { workflow_call: called, workflow_dispatch: byHand } = started;
  assert.deepEqual([called.inputs.files.default, byHand.inputs.files.default, called.inputs.advisory.default, byHand.inputs.advisory], ['all', 'all', false, undefined]);
  assert.equal(jobs.build.steps.find(({ name }) => name === 'Plan the machines').env.FILES, '${{ inputs.files }}');
  assert.equal(ci['nightly-blazegraph'].if, ci['nightly-devnet'].if);
  for (const { needs } of Object.values(ci)) assert.ok(![needs].flat().includes('nightly-blazegraph'), 'no job waits for it');
  const all = [jobs.build, jobs.tests, jobs.summary];
  assert.deepEqual(Object.values(jobs), all);
  for (const job of all) assert.equal(job['continue-on-error'], '${{ inputs.advisory || false }}');
  // A failed build that only warns counts as a success for the jobs after it.
  for (const job of all.slice(1)) assert.match(job.if, /needs\.build\.outputs\.packaged == 'success'/);
  assert.equal(jobs.build.steps.at(-1).id, 'packaged');
  const minutes = (job) => job['timeout-minutes'];
  const waiting = Object.values(parse(read('.github/workflows/nightly-ci.yml')).jobs).map(minutes);
  assert.ok([ci.changes, ...all].reduce((sum, job) => sum + minutes(job), 0) < Math.max(...waiting));
  // All machines work at the same time, so their limit counts once.
  assert.ok(Number(called.inputs.machines.default) <= jobs.tests.strategy['max-parallel']);
  for (const [name, job] of Object.entries(jobs)) {
    const limits = job.steps.map(minutes);
    assert.ok(limits.every(Number.isInteger), `${name}: every step has a limit`);
    assert.ok(minutes(job) > limits.reduce((sum, one) => sum + one, 0), name);
  }
  assert.equal(jobs.tests.steps.find(({ uses }) => uses?.startsWith('actions/setup-node@')).with['node-version'], '${{ matrix.node }}');
  const running = jobs.tests.steps.find(({ name }) => name === 'Run the tests');
  // The last file that starts gets up to ten minutes more.
  assert.ok(minutes(running) >= Number(running.env.MINUTES) + 12);
});
