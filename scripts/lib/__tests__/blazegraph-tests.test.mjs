import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { fetchForStore } from '../qa/blazegraph-tests/namespaces.mjs';
import { chosen, planMachines, testFiles } from '../qa/blazegraph-tests/plan.mjs';
import { judge, needsAnotherTry, nextList, nightPage, readTry, reasonOf, WHOLE_FILE } from '../qa/blazegraph-tests/results.mjs';
import { minutesFor, turnsOf } from '../qa/blazegraph-tests/run.mjs';
import { blazegraphInPlaceOfOxigraph } from '../qa/blazegraph-tests/store-plugin.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const known = JSON.parse(read('scripts/lib/qa/blazegraph-tests/known.json'));
const A = 'packages/query/test/a.test.ts';
const B = 'packages/storage/test/b.test.ts';
const list = (red = {}, skip = {}) => ({ why: { clock: 'Moves time.' }, skip, red });
const tried = (red = {}, cases = 10) => ({ cases, red, seconds: 1 });

test('every entry of the list names a test file and a reason that there is', () => {
  const files = Object.keys(known.red);
  assert.ok(files.length > 0);
  for (const file of files) {
    assert.ok(fs.existsSync(path.join(root, file)), file);
    const names = Object.entries(known.red[file]).flatMap(([why, own]) => { assert.ok(known.why[why], `${file}: ${why}`); assert.ok(own.length, file); return own; });
    assert.equal(new Set(names).size, names.length, `${file} has a case twice`);
  }
  assert.deepEqual(files, [...files].sort());
  // What is left out does not run, so it cannot be red either, and a path that fits nothing is left over.
  const inStorage = new Map(fs.readdirSync(path.join(root, 'packages/storage/test')).filter((file) => file.endsWith('.test.ts'))
    .map((file) => [`packages/storage/test/${file}`, 'vitest.config.ts']));
  const all = new Map([...inStorage, ...Object.keys(known.skip).filter((file) => !file.includes('*')).map((file) => [file, 'vitest.config.ts']), ...files.map((file) => [file, 'vitest.config.ts'])]);
  const running = new Set(chosen(all, 'all', known.skip));
  for (const file of files) assert.ok(running.has(file), `${file} is on the list and left out`);
  for (const pattern of Object.keys(known.skip)) assert.ok(chosen(all, 'all', { [pattern]: '' }).length < all.size, `${pattern} fits no file`);
});

test('a file runs with the config that starts no chain where it can, and of some packages only what names a store', (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'dkg-blazegraph-tests-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, text] of [['one', 'new OxigraphStore()'], ['two', 'render(<Page />)'], ['three', "await DKGAgent.create({ name: 'x' })"]]) {
    fs.mkdirSync(path.join(dir, 'packages/node-ui/test'), { recursive: true });
    fs.writeFileSync(path.join(dir, `packages/node-ui/test/${file}.test.ts`), text);
  }
  const files = testFiles({
    root: dir,
    configs: (name) => (name === 'agent' ? ['vitest.config.ts', 'vitest.unit.config.ts', 'vitest.blazegraph.config.ts'] : name === 'node-ui' ? ['vitest.config.ts'] : []),
    listFiles: (name, config) => (name === 'node-ui' ? ['test/one.test.ts', 'test/two.test.ts', 'test/three.test.ts']
      : config === 'vitest.unit.config.ts' ? ['test/unit.test.ts'] : ['test/chain.test.ts', 'test/unit.test.ts']),
  });
  assert.deepEqual(Object.fromEntries(files), {
    'packages/agent/test/unit.test.ts': 'vitest.unit.config.ts', 'packages/agent/test/chain.test.ts': 'vitest.config.ts',
    'packages/node-ui/test/one.test.ts': 'vitest.config.ts', 'packages/node-ui/test/three.test.ts': 'vitest.config.ts',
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
});

test('one try is read from the JSON report of Vitest', () => {
  const one = (title, status, failureMessages = []) => ({ ancestorTitles: ['group'], title, status, failureMessages });
  const result = { startTime: 1_000, endTime: 3_460, status: 'failed', message: '', assertionResults: [one('a', 'passed'), one('b', 'failed', ['Error: no\n at x']), one('c', 'skipped'), one('d', 'todo')] };
  assert.deepEqual(readTry(result), { cases: 2, red: { 'group > b': 'Error: no' }, seconds: 2.5 });
  assert.deepEqual(readTry({ ...result, assertionResults: [], message: 'Error: cannot load' }).red, { [WHOLE_FILE]: 'Error: cannot load' });
});

test('a red case is new when it is not on the list, stays red, and is green on Oxigraph', () => {
  const first = tried({ a: 'one', b: 'two', c: 'three', d: 'four' });
  const file = { first, second: tried({ a: 'one', b: 'later' , c: 'three' }), oxigraph: tried({ c: 'three' }), namespaces: 2 };
  assert.deepEqual(judge(A, file, list({ [A]: { clock: ['a', 'gone'] } })), {
    fresh: [{ name: 'b', reason: 'later' }], known: [{ name: 'a', why: 'clock' }], green: [{ name: 'gone', why: 'clock' }],
    once: [{ name: 'd', reason: 'four' }], everywhere: [{ name: 'c', reason: 'three' }],
  });
  const names = (record) => judge(A, record, list()).fresh.map(({ name }) => name);
  // A try without a result, or one in which the file did not even load, excuses nothing.
  assert.deepEqual(names({ first, namespaces: 1 }), ['a', 'b', 'c', 'd']);
  assert.deepEqual(names({ first, second: tried({ [WHOLE_FILE]: 'no' }), namespaces: 1 }), ['a', 'b', 'c', 'd']);
  assert.deepEqual(names({ first, second: first, oxigraph: tried({ [WHOLE_FILE]: 'no' }), namespaces: 1 }), []);
  assert.deepEqual(names({ first, second: first, namespaces: 0 }), []);
  assert.equal(judge(A, {}, list()).missing, true);
  assert.deepEqual([needsAnotherTry(first, list(), A), needsAnotherTry(tried({ a: '' }), list({ [A]: { clock: ['a'] } }), A), needsAnotherTry(tried(), list(), A)], [true, false, false]);
});

const plan = [{ machine: 1, files: [{ file: A }] }, { machine: 2, files: [{ file: B }] }];
const page = (machines, names = list()) => nightPage({ commit: 'abc', image: 'server:1@sha256:0', plan, machines, known: names });
const good = [{ machine: 1, control: true, files: { [A]: { first: tried(), namespaces: 3 } } }, { machine: 2, control: true, files: { [B]: { first: tried({}, 1), namespaces: 0 } } }];

test('a night without anything new passes', () => {
  const { text, problems } = page(good, list({}, { 'packages/storage/test/oxigraph-*.test.ts': '' }));
  assert.deepEqual(problems, []);
  assert.match(text, /Commit abc, server:1\. 2 files with 11 cases ran, 1 of them opened a store\. The list says which files are left out, and why\./);
  assert.match(text, /✅ Nothing new failed\./);
});

test('a night tells what is new, what did not run, and which machine is missing', () => {
  const red = { [A]: { first: tried({ 'shows <b>|x|</b>': 'Error: `no`' }), namespaces: 1 } };
  assert.deepEqual(page([{ machine: 1, control: true, files: red }, good[1]]).problems, ["1 case failed on Blazegraph and isn't on the list."]);
  assert.ok(page([{ machine: 1, control: true, files: red }, good[1]]).text.includes('  - shows \\<b\\>\\|x\\|\\</b\\>: Error: \\`no\\`'));
  assert.deepEqual(page([good[0]]).problems, ['Machine 2 left no results (1 file).']);
  assert.deepEqual(page([good[0], { machine: 2, control: true, files: { [B]: {} } }]).problems, ['1 file did not finish.']);
  assert.deepEqual(page([good[0], { machine: 2, control: false, files: {} }]).problems, ['The control test of machine 2 did not behave as it should, so nothing ran there.']);
});

test('the next list takes the new cases and drops those that are not red any more', () => {
  const before = list({ [A]: { clock: ['a', 'gone'] }, [B]: { clock: ['b'] } });
  const judged = new Map([[A, judge(A, { first: tried({ a: '', c: '' }), namespaces: 1 }, before)], [B, judge(B, { first: tried(), namespaces: 1 }, before)]]);
  assert.deepEqual(nextList(before, judged).red, { [A]: { clock: ['a'], open: ['c'] } });
  assert.deepEqual(before.red[A].clock, ['a', 'gone']);
});

test('the nightly starts all files, only warns, and every job outlasts its steps', () => {
  const { jobs } = parse(read('.github/workflows/blazegraph-tests.yml'));
  const { jobs: ci } = parse(read('.github/workflows/ci.yml'));
  assert.deepEqual(ci['nightly-blazegraph'].with, { advisory: true });
  assert.equal(ci['nightly-blazegraph'].if, ci['nightly-devnet'].if);
  for (const { needs } of Object.values(ci)) assert.ok(![needs].flat().includes('nightly-blazegraph'), 'no job waits for it');
  assert.deepEqual([jobs.tests, jobs.summary].map((job) => job['continue-on-error']), ['${{ inputs.advisory || false }}', '${{ inputs.advisory || false }}']);
  const limits = jobs.tests.steps.map((step) => step['timeout-minutes']);
  assert.ok(limits.every(Number.isInteger), 'every step has a limit');
  assert.ok(jobs.tests['timeout-minutes'] > limits.reduce((sum, one) => sum + one, 0));
  assert.equal(jobs.tests.steps.find(({ uses }) => uses?.startsWith('actions/setup-node@')).with['node-version'], '${{ matrix.node }}');
  const running = jobs.tests.steps.find(({ name }) => name === 'Run the tests');
  assert.ok(running['timeout-minutes'] >= Number(running.env.MINUTES) + 20);
});
