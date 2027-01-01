// Which tries the runner of "Tests on Blazegraph" makes, with a stand-in for Vitest that answers from a list.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { judge } from '../qa/blazegraph-tests/results.mjs';
import { runFiles } from '../qa/blazegraph-tests/run.mjs';

/** Notes how it was started and reports what `answers.json` holds for that try: its cases and how many stores it opened. A file without an answer ends the process. */
const STAND_IN = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const { BLAZEGRAPH_TESTS_CONTROL: control, BLAZEGRAPH_TESTS_STORE: store, BLAZEGRAPH_TESTS_REPORT: report, BLAZEGRAPH_TESTS_USE: use } = process.env;
const root = join(process.cwd(), '../..');
const files = control ? ['control'] : process.argv.slice(3, process.argv.indexOf('--config'));
const calls = existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').split('\\n') : [];
appendFileSync(join(root, 'calls'), files.join(' + ') + ' on ' + store + '\\n');
const answers = JSON.parse(readFileSync(join(root, 'answers.json'), 'utf8'));
const results = {};
for (const file of files) {
  const tries = answers[file + ' on ' + store] ?? [];
  const own = tries[Math.min(calls.filter((call) => call.endsWith(' on ' + store) && call.split(' on ')[0].split(' + ').includes(file)).length, tries.length - 1)];
  if (!own) process.exit(1);
  const { namespaces = 2, ...cases } = own;
  const failed = Object.values(cases).some(Boolean);
  // As Vitest does, which reports all the same.
  if (failed) process.exitCode = 1;
  results[join(process.cwd(), file)] = { state: failed ? 'failed' : 'passed', seconds: 1, errors: [], groups: [], strays: [], cases: Object.entries(cases).map(([name, message]) => ({ name, ...(message ? { state: 'failed', message } : { state: 'passed' }) })) };
  if (!control) appendFileSync(use, JSON.stringify({ file: join(process.cwd(), file), namespaces, makeMs: 5 }) + '\\n');
}
writeFileSync(report, JSON.stringify(results));
`;
const CONTROL = {
  'control on blazegraph': [{ a: '', b: '', c: '', d: '', f: '', 'HAS TO FAIL: e': 'AssertionError: expected [] to deeply equal [ 1 ]' }],
  'control on oxigraph': [{ a: '', b: '', c: '', d: '', f: '', 'HAS TO FAIL: e': '' }],
};
const CONTROLS = ['control on blazegraph', 'control on oxigraph'];

function checkout(t, answers) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blazegraph-tests-runner-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
  put('packages/cli/blazegraph-image-metadata.cjs', "console.log('<namespace/>');");
  put('packages/query/package.json', '{}');
  put('packages/query/node_modules/vitest/package.json', '{"name":"vitest","version":"0.0.0"}');
  put('packages/query/node_modules/vitest/vitest.mjs', STAND_IN);
  const answer = (own) => put('answers.json', JSON.stringify(own));
  answer({ ...CONTROL, ...answers });
  const calls = () => { const text = fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n'); fs.rmSync(path.join(root, 'calls')); return text; };
  const run = async (names, known = { red: {} }, kept = []) => {
    await runFiles({ files: names.map((name) => ({ file: `packages/query/${name}`, config: 'vitest.config.ts', seconds: name === 'long' ? 200 : 1 })), known, server: 'http://127.0.0.1:1/bigdata',
      root, work: path.join(root, 'work'), minutes: 5, keep: (result) => { kept.push(structuredClone(result)); }, log() {} });
    return kept.at(-1);
  };
  return { answer, calls, run };
}

test('a new failure gets a second try alone and then one on Oxigraph, and nothing else does', async (t) => {
  const { calls, run } = checkout(t, {
    'new on blazegraph': [{ x: 'Error: no', y: '', namespaces: 3 }, { x: 'Error: no', y: '', namespaces: 1 }], 'new on oxigraph': [{ x: '', y: '', namespaces: 0 }],
    'flaky on blazegraph': [{ x: 'Error: late' }, { x: '' }],
    'listed on blazegraph': [{ x: 'Error: usual' }],
    'anywhere on blazegraph': [{ x: 'Error: no' }], 'anywhere on oxigraph': [{ x: 'Error: no' }],
    'differs on blazegraph': [{ x: 'Error: no' }], 'differs on oxigraph': [{ x: 'Error: no fixture' }],
    'green on blazegraph': [{ x: '' }],
  });
  const known = { red: { 'packages/query/listed': { clock: { x: 'usual' } }, 'packages/query/green': { clock: { x: 'usual' } } } };
  const { control, files } = await run(['new', 'flaky', 'listed', 'anywhere', 'differs', 'green'], known);
  assert.equal(control, true);
  assert.deepEqual(calls(), [...CONTROLS, 'new + flaky + listed + anywhere + differs + green on blazegraph', 'new on blazegraph', 'new on oxigraph', 'flaky on blazegraph',
    'anywhere on blazegraph', 'anywhere on oxigraph', 'differs on blazegraph', 'differs on oxigraph']);
  const kinds = Object.fromEntries(Object.entries(files).map(([file, record]) => [path.basename(file),
    Object.entries(judge(file, record, known)).filter(([, ones]) => ones.length).map(([kind, ones]) => `${kind}: ${ones.map(({ name, without, there }) => [name, without, there].filter(Boolean).join(' / ')).join(', ')}`).join('; ')]));
  assert.deepEqual(kinds, { new: 'fresh: x', flaky: 'once: x', listed: 'known: x', anywhere: 'everywhere: x', differs: 'fresh: x / Error: no fixture', green: 'green: x' });
  // The most that one try opened counts, so a comparison on Oxigraph doesn't take a file off the ones with a store.
  assert.deepEqual(['green', 'new'].map((file) => files[`packages/query/${file}`].namespaces), [2, 3]);
});

test('a file that ends its test process costs the others in its batch nothing', async (t) => {
  const { calls, run } = checkout(t, { 'good on blazegraph': [{ x: '', namespaces: 4 }, { x: '', namespaces: 1 }] });
  const { files } = await run(['good', 'ends']);
  assert.deepEqual(calls(), [...CONTROLS, 'good + ends on blazegraph', 'good on blazegraph', 'ends on blazegraph']);
  assert.deepEqual([files['packages/query/good'].first.cases, files['packages/query/ends'].first], [1, undefined]);
  // The process that both shared left no report, but it noted what it had opened.
  assert.equal(files['packages/query/good'].namespaces, 4);
});

test('what a try shows is kept before the next one starts', async (t) => {
  const { run } = checkout(t, { 'new on blazegraph': [{ x: 'Error: no' }], 'new on oxigraph': [{ x: '' }] });
  const kept = [];
  await run(['new', 'ends'], undefined, kept);
  // Nothing at first, then both together, each one alone, and the new failure twice more.
  assert.deepEqual(kept.map(({ files }) => Object.values(files).map((record) => ['first', 'second', 'oxigraph'].filter((one) => record[one]).join(' + ') || 'nothing')),
    [[], ['nothing', 'nothing'], ['first', 'nothing'], ['first', 'nothing'], ['first + second', 'nothing'], ['first + second + oxigraph', 'nothing']]);
});

test('when the time is over, nothing new starts, and what there is stays', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // `gone` ends the process of its batch, so both are tried alone, and the long file comes after them. The five minutes are
  // over as soon as this try of the new failure is there.
  for (const [last, others, tries] of [['first', [], [1, 0, 0]], ['second', ['gone on blazegraph', 'long on blazegraph', 'new on blazegraph'], [2, 0, 1]]]) {
    const { calls, run } = checkout(t, { 'new on blazegraph': [{ x: 'Error: no' }], 'long on blazegraph': [{ x: '' }] });
    const kept = [];
    kept.push = (one) => { if (one.files['packages/query/new']?.[last]) t.mock.timers.tick(300_000); return Array.prototype.push.call(kept, one); };
    const { files } = await run(['new', 'gone', 'long'], undefined, kept);
    assert.deepEqual(calls(), [...CONTROLS, 'new + gone on blazegraph', 'new on blazegraph', ...others]);
    assert.deepEqual(Object.values(files).map(({ first, second, oxigraph }) => [first, second, oxigraph].filter(Boolean).length), tries);
  }
});

test('no file starts when the control does not behave on one of the stores, and no result of an earlier run in the same folder counts', async (t) => {
  const { answer, calls, run } = checkout(t, { 'good on blazegraph': [{ x: '' }] });
  assert.equal((await run(['good'])).files['packages/query/good'].first.cases, 1);
  calls();
  answer(CONTROL);
  const again = (await run(['good'])).files['packages/query/good'];
  assert.deepEqual([again.first, again.namespaces], [undefined, undefined]);
  calls();
  answer({ 'good on blazegraph': [{ x: '' }] });
  const kept = [];
  await run(['good'], { red: {} }, kept);
  assert.deepEqual(kept, [{ control: true, files: {} }, { control: false, files: {} }]);
  assert.deepEqual(calls(), ['control on blazegraph', 'control on blazegraph']);
  // The comparison would ask Blazegraph once more.
  answer({ ...CONTROL, 'control on oxigraph': CONTROL['control on blazegraph'], 'good on blazegraph': [{ x: '' }] });
  assert.deepEqual(await run(['good']), { control: false, files: {} });
  assert.deepEqual(calls(), [...CONTROLS, 'control on oxigraph']);
  // One slow moment is no reason to do nothing.
  answer({ ...CONTROL, 'control on blazegraph': [{ a: 'Error: late' }, ...CONTROL['control on blazegraph']], 'good on blazegraph': [{ x: '' }] });
  assert.equal((await run(['good'])).files['packages/query/good'].first.cases, 1);
  assert.deepEqual(calls(), ['control on blazegraph', ...CONTROLS, 'good on blazegraph']);
});
