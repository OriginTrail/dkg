import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// The real npm adapters in a process of their own, as the CLI runs them, against
// a stubbed `npm` that keeps staged copies in a folder, as the registry does.
// Like npm, the stub prints notices on stderr and repeats the request in its
// errors; each holds NPM_TEXT, which must never reach the release tool's
// output or errors. Like npm, it saves a download under the name and version
// the archive gives itself, and it runs with the NODE_OPTIONS it is given, so
// a confined download is confined here too, and that download first uses the
// network; a process of its own records each call first. `configure` makes
// `npm dist-tag ls` fail with an error code for a package (E404: a name the
// registry does not have yet) and npm refuse to stage one package (E500), gives
// packages no trusted publisher, or publishes what is staged, as an approval
// does; `archiveNames` sets the name and version that a staged copy's archive
// gives itself.
export const NPM_TEXT = 'printed-by-npm-only';
export const SECRET = '135791';
export function npmShim(f) {
  const root = fs.mkdtempSync(path.join(f.root, 'npm-')), bin = path.join(root, 'bin'), state = path.join(root, 'state');
  const calls = path.join(root, 'calls.jsonl'), settings = path.join(root, 'settings.json');
  fs.mkdirSync(bin); fs.mkdirSync(state);
  const names = Object.fromEntries(f.manifest.packages.map(pkg => [path.basename(pkg.tarball), [pkg.name, pkg.version]]));
  const record = path.join(bin, 'record.cjs'), script = path.join(bin, 'npm.cjs');
  fs.writeFileSync(record, `require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(),
  otp: process.env.npm_config_otp ?? process.env.NPM_CONFIG_OTP ?? null, terminal: Boolean(process.stdin.isTTY), nodeOptions: process.env.NPM_NODE_OPTIONS || null,
  oidc: [process.env.ACTIONS_ID_TOKEN_REQUEST_URL, process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN].filter(Boolean) }) + '\\n');
`);
  fs.writeFileSync(script, `const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const args = process.argv.slice(2), state = ${JSON.stringify(state)}, text = ${JSON.stringify(NPM_TEXT)};
const { tags = {}, failStage, noPublisher = [], approved = false } = JSON.parse(fs.readFileSync(${JSON.stringify(settings)}, 'utf8'));
console.error('npm notice ' + text);
// exitCode rather than exit(), so the error text reaches the pipe in full.
const fail = (code, request) => {
  console.log(text);
  console.error('npm error code ' + code + '\\nnpm error ' + request + ' - ' + text);
  process.exitCode = 1;
};
const entries = () => fs.readdirSync(state).filter(name => name.endsWith('.json')).map(name => JSON.parse(fs.readFileSync(path.join(state, name), 'utf8')));
const integrity = file => 'sha512-' + createHash('sha512').update(fs.readFileSync(file)).digest('base64');
if (args[0] === '--version') console.log('11.21.3');
else if (args[0] === 'view') {
  const copy = approved && entries().find(entry => entry.packageName + '@' + entry.version === args[1]);
  if (copy) console.log(JSON.stringify({ integrity: integrity(path.join(state, copy.id + '.tgz')) }));
  else { console.log(JSON.stringify({ error: { code: 'E404' } })); process.exitCode = 1; }
} else if (args[0] === 'dist-tag' && args[1] === 'ls') {
  if (tags[args[2]]) fail(tags[args[2]], 'GET /-/package/' + args[2] + '/dist-tags');
  else console.log('latest: 10.0.24');
} else if (args[0] === 'stage' && args[1] === 'list') {
  console.log(JSON.stringify(approved ? [] : entries().filter(entry => entry.packageName === args[2]).map(({ manifest, ...entry }) => entry), null, 2));
} else if (args[0] === 'stage' && args[1] === 'publish') {
  const [name, version] = ${JSON.stringify(names)}[path.basename(args[2])], id = randomUUID(), dryRun = args.includes('--dry-run');
  if (noPublisher.includes(name) && !dryRun) fail('ENEEDAUTH', 'POST /-/stage/package/' + name);
  else if (name === failStage && !dryRun) fail('E500', 'POST /-/stage/package/' + name);
  else if (!dryRun && entries().some(entry => entry.packageName === name && entry.version === version)) fail('E409', 'POST /-/stage/package/' + name);
  else {
    if (noPublisher.includes(name)) console.error('npm warn This command requires you to be logged in to https://registry.npmjs.org/ (dry-run)');
    if (!dryRun) {
      fs.copyFileSync(args[2], path.join(state, id + '.tgz'));
      fs.writeFileSync(path.join(state, id + '.json'), JSON.stringify({ id, packageName: name, version, tag: args[args.indexOf('--tag') + 1], status: 'validating' }));
    }
    console.log(JSON.stringify({ [name]: { id: name + '@' + version, name, version, integrity: integrity(args[2]), ...(dryRun ? {} : { stageId: id }) } }, null, 2));
  }
} else if (args[0] === 'stage' && args[1] === 'download') {
  // As npm 11 names the file: after the archive's own name and version, unchecked.
  const entry = entries().find(item => item.id === args[2]);
  const { name, version } = entry.manifest ?? { name: entry.packageName, version: entry.version };
  const failed = error => fail(error.code, 'GET /-/stage/' + args[2] + '/tarball');
  const save = () => {
    try {
      fs.copyFileSync(path.join(state, args[2] + '.tgz'), path.resolve(process.cwd(), name.replace('@', '').replace('/', '-') + '-' + version + '-' + args[2] + '.tgz'));
      console.log('downloaded');
    } catch (error) { failed(error); }
  };
  // Nothing listens there: only a refusal by Node.js itself counts.
  try {
    const socket = require('node:net').connect(9, '127.0.0.1', () => { socket.destroy(); save(); });
    socket.on('error', error => (error.code === 'ERR_ACCESS_DENIED' ? failed(error) : save()));
  } catch (error) { failed(error); }
} else process.exitCode = 91;
`);
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh
NPM_NODE_OPTIONS="$NODE_OPTIONS" NODE_OPTIONS= '${process.execPath}' '${record}' "$@" || exit 90
exec '${process.execPath}' '${script}' "$@"
`, { mode: 0o755 });
  const configure = (value = {}) => fs.writeFileSync(settings, JSON.stringify(value));
  const archiveNames = (id, manifest) => {
    const file = path.join(state, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), manifest }));
  };
  configure();
  return { bin, state, configure, archiveNames, recorded: () => fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) };
}
// Runs the staged command with npm from `shim`, a one-time code in its
// environment and f.root/tmp as its temporary folder, and prints an error in
// full, cause and progress included. Every run is checked: none of npm's text
// and no code reaches what it prints. f.root/tmp is a link, as the temporary
// folder is on macOS (/var is /private/var), and npm resolves its working
// directory, so a download folder confined by a path through the link fails.
// `oidc` runs it as CI does, `trusted`, with those two values for the job's
// OIDC request; they must not reach what it prints either.
export function runStaged(f, shim, { oidc } = {}) {
  const runner = path.join(f.root, 'run-staged.mjs'), tmp = path.join(f.root, 'tmp');
  if (!fs.existsSync(tmp)) {
    fs.mkdirSync(path.join(f.root, 'tmp-real'));
    fs.symlinkSync(path.join(f.root, 'tmp-real'), tmp, 'dir');
  }
  fs.writeFileSync(runner, `import { preparedRelease } from ${JSON.stringify(new URL('../package-certification/publish.mjs', import.meta.url).href)};
import { releaseGitFixture } from ${JSON.stringify(new URL('./package-certification-fixture.mjs', import.meta.url).href)};
const { bundle, receiptFile, expected } = JSON.parse(process.argv[2]);
try {
  const progress = await preparedRelease({ mode: 'publish', staged: true, bundle, receiptFile, expected, tags: ['canary'],
    ...releaseGitFixture(expected), ${oidc ? 'trusted: true' : 'readDist: () => null'}, otp: ${JSON.stringify(SECRET)}, askOtp: null });
  console.log(JSON.stringify({ progress }));
} catch (error) {
  console.error(error);
  console.log(JSON.stringify({ message: error.message, progress: error.progress }));
}
`);
  const run = spawnSync(process.execPath, [runner, JSON.stringify({ bundle: f.bundle, receiptFile: f.receiptFile, expected: f.expected })], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, PATH: `${shim.bin}${path.delimiter}${process.env.PATH}`, NPM_CONFIG_OTP: '999999', TMPDIR: tmp,
      ...(oidc ? { ACTIONS_ID_TOKEN_REQUEST_URL: oidc[0], ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidc[1] } : {}) },
  });
  assert.equal(run.status, 0, run.stderr);
  for (const output of [run.stdout, run.stderr]) {
    for (const text of [NPM_TEXT, SECRET, '999999', ...(oidc ?? [])]) assert.ok(!output.includes(text), `${text} reached the output:\n${output}`);
  }
  return { ...JSON.parse(run.stdout.trim().split('\n').at(-1)), output: run.stdout };
}
