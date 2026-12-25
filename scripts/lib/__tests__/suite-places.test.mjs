import assert from 'node:assert/strict';
import test from 'node:test';
import { isDevnetScript, isHarness, placementProblems, startablePrograms, startedScripts } from '../qa/suite-places.mjs';

test('scripts are followed through lists, loops and scripts that start others', () => {
  const files = {
    'sweep.sh': '# devnet-test-only-mentioned.sh\nSCRIPTS=(\n  "one"\n  "two"\n)\nfor id in "${SCRIPTS[@]}"; do\n  script="devnet-test-${id}.sh"\ndone\n',
    'loop.sh': 'for p in x y-z; do\n  bash "scripts/devnet-probe-${p}.sh"\ndone\n',
    'devnet-test-one.sh': 'node scripts/devnet-soak-part.mjs',
    'devnet-soak-part.mjs': '// like devnet-test-only-mentioned.sh\n',
    ...Object.fromEntries(['devnet-test-two.sh', 'devnet-probe-x.sh', 'devnet-probe-y-z.sh'].map((name) => [name, ''])),
  };
  const started = (over = {}) => startedScripts(['sweep.sh', 'loop.sh'], (file) => ({ ...files, ...over })[file]);
  assert.deepEqual(started(), ['devnet-probe-x.sh', 'devnet-probe-y-z.sh', 'devnet-soak-part.mjs', 'devnet-test-one.sh', 'devnet-test-two.sh']);
  // What can't be read must not look like "starts nothing".
  assert.throws(() => started({ 'devnet-test-two.sh': undefined }), /devnet-test-two\.sh is started, but it isn't in the scripts folder/);
  assert.throws(() => started({ 'devnet-test-two.sh': 'bash scripts/devnet-test-${name}.sh' }), /can't tell which scripts it starts/);
  assert.throws(() => started({ 'loop.sh': 'for id in "${LIST[@]}"; do x "devnet-test-${id}.sh"; done' }), /has no list LIST/);
});

test('which files and root scripts need a place', () => {
  for (const file of ['devnet-test.sh', 'devnet-test-a.mjs', 'devnet-probe-a.sh', 'devnet-soak.sh']) assert.ok(isDevnetScript(file), file);
  for (const file of ['devnet.sh', 'devnet-comprehensive.sh', 'devnet-test-a.md']) assert.ok(!isDevnetScript(file), file);
  assert.ok(isHarness('test:m1:rfc64-a'));
  for (const name of ['test:m1:rfc64-a:unit', 'test:gate0:rfc64-a:verify', 'test:devnet:a']) assert.ok(!isHarness(name), name);
});

test('every suite, script and harness needs one place, and every place has to be true', () => {
  const list = {
    comprehensive: [{ id: 'sweep', script: 'scripts/devnet-test-r.sh' }],
    networkExtras: [{ id: 'a', starts: ['devnet-test-s.sh'] }, { id: 'h', pnpm: 'test:m1:h' }],
    elsewhere: { 'devnet-test-m.sh': 'Only prints that it is retired.' },
  };
  const problems = (over = {}, change = {}) => placementProblems({
    list: { ...list, ...change }, suites: ['a'], scripts: ['devnet-test-r.sh', 'devnet-test-s.sh', 'devnet-test-m.sh'], harnesses: ['test:m1:h'],
    read: () => '', readSuite: () => 'runs devnet-test-s.sh', ...over,
  }).join('\n');
  assert.equal(problems(), '');
  assert.match(problems({ suites: ['a', 'new-suite'] }), /new-suite runs nowhere\. Give it a place in devnet\/suites\.json/);
  assert.match(problems({ harnesses: ['test:m1:h', 'test:m4:new'] }), /test:m4:new runs nowhere/);
  assert.match(problems({}, { comprehensive: [] }), /devnet-test-r\.sh runs nowhere/);
  assert.match(problems({}, { elsewhere: {} }), /devnet-test-m\.sh runs nowhere/);
  assert.match(problems({ readSuite: () => '' }), /a says that it starts devnet-test-s\.sh, but it doesn't name/);
  assert.match(problems({}, { elsewhere: { ...list.elsewhere, 'devnet-test-m.sh': ' ' } }), /no reason for devnet-test-m\.sh/);
  assert.match(problems({}, { elsewhere: { ...list.elsewhere, a: 'Somebody starts this by hand.' } }), /a is in "elsewhere" although the workflow starts it/);
  assert.match(problems({}, { elsewhere: { ...list.elsewhere, gone: 'Somebody starts this by hand.' } }), /"elsewhere" names gone, which doesn't exist/);
});

test('a program in a folder of devnet/ needs a place when somebody is meant to start it', () => {
  const texts = { 'devnet/a/proof.mjs': '#!/usr/bin/env node', 'devnet/b/run.mjs': '', 'devnet/c/named.sh': '', 'devnet/c/helper.mjs': '',
    'devnet/c/x.test.mjs': '#!/usr/bin/env node', 'devnet/_bootstrap/tool.cjs': '#!/usr/bin/env node', 'devnet/a/readme.ts': '#!/usr/bin/env node' };
  const rootScripts = { 'test:devnet:b-by-hand': 'node devnet/b/run.mjs', 'test:devnet:c': 'pnpm --filter @devnet/c test' };
  const programs = startablePrograms({ files: Object.keys(texts), read: (file) => texts[file], rootScripts,
    guidesOf: (folder) => folder === 'c' ? 'Start it with `./named.sh`.' : '' });
  assert.deepEqual(programs, ['devnet/a/proof.mjs', 'devnet/b/run.mjs', 'devnet/c/named.sh']);

  const problems = (networkExtras, elsewhere = {}) => placementProblems({ list: { comprehensive: [], networkExtras, elsewhere },
    suites: [], scripts: [], harnesses: [], programs, rootScripts, read: () => undefined, readSuite: () => '' });
  assert.equal(problems([]).length, 3);
  assert.match(problems([])[0], /devnet\/a\/proof\.mjs runs nowhere/);
  // As the script of an entry, through the root script of one, or with the reason why not.
  assert.deepEqual(problems([{ id: 'proof', script: 'devnet/a/proof.mjs' }, { id: 'c' }], { 'devnet/b/run.mjs': 'Needs data that only one machine has.' }), []);
  assert.deepEqual(problems([{ id: 'proof', script: 'devnet/a/proof.mjs' }, { id: 'c' }, { id: 'by-hand', pnpm: 'test:devnet:b-by-hand' }]), []);
});
