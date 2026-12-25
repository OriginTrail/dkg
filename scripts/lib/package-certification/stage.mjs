// Staged publication (`publish-prepared --staged`). `npm stage publish` puts a
// version in the registry unpublished and asks for no 2FA. npm publishes it
// when a maintainer approves it, and npmjs.com approves up to 100 staged
// versions, one per package, with one 2FA challenge. Needs npm 11.15.0 or newer
// on Node.js 22.14.0 or newer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { fileIdentity, hash } from './bundle.mjs';

export const STAGE_NPM = '11.15.0';
// npm's floor for staged publishing; it also has Node's permission model,
// which confines each download (see `download` below).
export const STAGE_NODE = '22.14.0';
const BATCH_LIMIT = 100;
export const STAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// npm approves each version of a batch on its own, so a failure can leave a
// consumer published before its dependency. A stage therefore never carries a
// tag nodes update from: `latest`, `dev`, `beta` and `next` by default
// (packages/cli/src/update/npm-registry.ts), `mainnet` and `testnet` through
// network/*.json. release:promote moves those once every version is published.
export const NODE_CHANNELS = Object.freeze(['latest', 'dev', 'beta', 'next', 'mainnet', 'testnet']);

export const identity = pkg => ({ size: pkg.size, sha256: pkg.sha256, integrity: pkg.integrity });
function atLeast(version, floor) {
  const parse = text => /^(\d+)\.(\d+)\.(\d+)/.exec(text)?.slice(1).map(Number);
  const [have, need] = [parse(version), parse(floor)];
  const first = have?.findIndex((part, i) => part !== need[i]);
  return Boolean(have) && (first === -1 || have[first] > need[first]);
}

// npm with quietNpm's guarantees (`run`): no terminal, none of npm's output
// passed on, and no one-time code, since staging, listing and downloading
// take none.
export function npmStage(registry, run) {
  const at = registry ? ['--registry', registry] : [];
  return {
    // npm runs on the Node.js that runs this tool.
    node: process.versions.node,
    version: async () => (await run(['--version'])).trim(),
    list: async pkg => JSON.parse(await run(['stage', 'list', pkg.name, '--json', ...at])),
    // With --json npm prints `{ "<name>": { ..., "stageId": "<uuid>" } }`.
    stage: async (pkg, tarball, channel) => {
      const printed = await run(['stage', 'publish', tarball, '--access', 'public', '--tag', channel, '--json', ...at], { timeout: 30 * 60_000 });
      let id;
      try { id = JSON.parse(printed)?.[pkg.name]?.stageId; } catch { /* found by listing */ }
      return typeof id === 'string' && STAGE_ID.test(id) ? id : undefined;
    },
    // npm saves the staged tarball in its working directory, under a file name
    // made of the archive's own name and version, unchecked: an archive can
    // name a path outside `directory`. npm therefore runs confined to
    // `directory` (Node's permission model), with its cache there and no log
    // file, so such a write fails and nothing lands anywhere else.
    download: (id, directory) => run(['stage', 'download', id, '--cache', path.join(directory, 'cache'), '--logs-max=0', '--no-update-notifier', ...at],
      { cwd: directory, confine: directory, timeout: 30 * 60_000 }),
  };
}

// Only npm's error code, never npm's output.
export async function npmStep(failure, step) {
  try { return await step(); }
  catch (error) {
    const code = typeof error?.code === 'string' ? error.code : undefined;
    throw Object.assign(new Error(`${failure}${code ? ` (${code})` : ''}`), { code });
  }
}

// npm answers E404 for the dist-tags of a name the registry does not have yet:
// a package new in this release has no tags and is staged like the rest. Any
// other failure stops the run before anything is staged.
export async function tagsOf(readTags, pkg) {
  try { return await readTags(pkg); }
  catch (error) { if (error?.code === 'E404') return {}; throw error; }
}

// npm's staged copy of this version, if it holds one. A batch takes one version
// per package, so staged copies of other versions are named.
async function stagedCopy(npm, pkg, note) {
  const listed = await npmStep(`npm could not list the staged versions of ${pkg.name}`, () => npm.list(pkg));
  assert.ok(Array.isArray(listed), `npm gave no list of the staged versions of ${pkg.name}`);
  const mine = listed.filter(item => (item?.packageName ?? pkg.name) === pkg.name);
  for (const item of mine) if (item.version !== pkg.version) note?.(`npm also holds ${pkg.name}@${item.version} staged (${item.id}); leave it out of this batch`);
  const copies = mine.filter(item => item.version === pkg.version);
  assert.ok(copies.length <= 1, `npm holds ${copies.length} staged copies of ${pkg.name}@${pkg.version}: reject all but one, then run the same command again`);
  return copies[0];
}

// Downloads what npm holds under the stage id and compares it with the
// certified bytes, so an approval can only publish those.
async function checkStaged(npm, pkg, item, channel) {
  const at = `${pkg.name}@${pkg.version}`;
  assert.ok(typeof item.id === 'string' && STAGE_ID.test(item.id), `npm lists ${at} as staged without a stage id`);
  const reject = `reject it on npmjs.com (or with npm stage reject ${item.id}), then run the same command again`;
  assert.equal(item.tag, channel, `${at} is staged with the tag ${item.tag}, not ${channel}, and a staged version keeps its tag: ${reject}`);
  const certified = await npmStep(`npm could not download the staged ${at} (${item.id})`, async () => {
    // Its real path: npm resolves the file it saves against one.
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-staged-')));
    try {
      await npm.download(item.id, directory);
      const saved = fs.readdirSync(directory).filter(name => name.endsWith('.tgz'));
      return saved.length === 1 && isDeepStrictEqual(fileIdentity(path.join(directory, saved[0])), identity(pkg));
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }).catch(error => {
    if (error.code === 'E404') throw new Error(`${error.message}: npm can take a few minutes to offer a new copy, so try again then`);
    if (error.code !== 'ERR_ACCESS_DENIED') throw error;
    throw new Error(`${error.message}: npm tried to write outside the download folder, as an archive whose name or version leads elsewhere makes it do. Do not approve it: ${reject}`);
  });
  assert.ok(certified, `The staged ${at} (${item.id}) is not the certified tarball. Do not approve it: ${reject}`);
}

function report({ status, dryRun, awaitingApproval, processing, stranded }, { channel, version, log }) {
  for (const { package: name, dependency } of stranded) log(`${name}@${version} is published, but its dependency ${dependency}@${version} is not: installs of ${name}@${version} fail until it is`);
  for (const name of processing) log(`${name}@${version} has the ${channel} tag, but npm does not show the version yet: an approval is still processing. Run the same command again in a few minutes`);
  if (status === 'published') log(`Every package is published at ${version} with the certified bytes`);
  if (awaitingApproval.length === 0) return;
  const count = awaitingApproval.length === 1 ? '1 staged version' : `${awaitingApproval.length} staged versions`;
  log(`${count} with the ${channel} tag ${awaitingApproval.length === 1 ? 'awaits' : 'await'} approval; npm holds the certified tarball of each:`);
  for (const item of awaitingApproval) log(`  ${item.package}@${item.version}  stage ${item.stageId}  shasum ${item.shasum}${item.status ? `  (${item.status})` : ''}`);
  log(`Approve them as one batch on npmjs.com: open Staged Packages in your account settings, choose Add to batch on each version above (Approve stays off while one is validating), check that the Batched list shows exactly these, choose Approve (${awaitingApproval.length}), then Approve packages, and answer the one 2FA challenge. Then run the same command again: it confirms what is published${dryRun ? '' : ' and stages only what is left'}.`);
}

export async function requireStagingTools(npm) {
  assert.ok(atLeast(npm.node, STAGE_NODE), `Staged publishing needs Node.js ${STAGE_NODE} or newer, and this is ${npm.node}. Use a newer Node.js 22, then run the same command again`);
  const npmVersion = await npmStep('npm did not report its version', () => npm.version());
  assert.ok(atLeast(npmVersion, STAGE_NPM), `Staged publishing needs npm ${STAGE_NPM} or newer, and this npm is ${npmVersion}. Install a newer one (for example npm install --global npm@11), then run the same command again`);
}

// What is published already, and what is left to stage, dependencies first.
export function splitPublished(state, order) {
  const published = new Set(state.filter(s => s.exists).map(s => s.pkg.name));
  const pending = order.filter(pkg => !published.has(pkg.name));
  assert.ok(pending.length <= BATCH_LIMIT, `npm approves at most ${BATCH_LIMIT} staged versions in one batch, and ${pending.length} are unpublished`);
  return { published, pending };
}

// Every read comes first: the npm version, then each unpublished package's
// staged copy, whose bytes and tag must match, or its tag if an approval is
// still processing. `recheck` then verifies the certificate and evidence again,
// and the remaining packages are staged in dependency order, each checked like
// a staged copy right after. Nothing is published until it is approved.
// `complete` (verify-staged) stops instead when a package is left to stage, so
// nobody is told to approve part of a release.
export async function stagePrepared({ state, order, edges, channel, bundle, version, dryRun, complete, npm, readTags, recheck, log }) {
  await requireStagingTools(npm);
  const { published, pending } = splitPublished(state, order);
  const awaiting = [], processing = [], toStage = [];
  for (const pkg of pending) {
    const item = await stagedCopy(npm, pkg, log);
    if (item) {
      await checkStaged(npm, pkg, item, channel);
      awaiting.push({ pkg, item });
    } else if ((await tagsOf(readTags, pkg))?.[channel] === pkg.version) processing.push(pkg);
    else toStage.push(pkg);
  }
  assert.ok(!complete || toStage.length === 0, `Approve nothing yet: npm holds no copy, staged or published, of ${toStage.map(pkg => `${pkg.name}@${pkg.version}`).join(', ')}. Stage them first (run the staging workflow again for the release tag), then run the same command again`);
  await recheck();
  const describe = pkg => ({ package: pkg.name, tag: channel });
  const progress = { mode: 'publish', staged: true, dryRun, reused: state.filter(s => s.exists).map(s => s.pkg.name), completed: [], planned: toStage.map(describe) };
  try {
    for (const pkg of toStage) {
      const tarball = path.join(bundle, pkg.tarball);
      assert.deepEqual(fileIdentity(tarball), identity(pkg), `tarball changed before staging: ${pkg.name}`);
      log(`${dryRun ? 'Would stage' : 'Staging'} ${pkg.name}@${pkg.version} (${channel})`);
      if (dryRun) continue;
      const id = await npmStep(`npm could not stage ${pkg.name}@${pkg.version}`, () => npm.stage(pkg, tarball, channel));
      progress.completed.push(describe(pkg));
      assert.deepEqual(fileIdentity(tarball), identity(pkg), `tarball changed during staging: ${pkg.name}`);
      const item = id ? { id, tag: channel } : await stagedCopy(npm, pkg);
      assert.ok(item, `npm staged ${pkg.name}@${pkg.version} but does not list it`);
      await checkStaged(npm, pkg, item, channel);
      awaiting.push({ pkg, item });
      log(`Staged ${pkg.name}@${pkg.version} as ${item.id}; npm holds the certified tarball`);
    }
  } catch (cause) {
    // The messages above carry npm's error code at most, never npm's output.
    const error = new Error(`Staging stopped: ${cause?.message ?? cause}. Staged in this run: ${JSON.stringify(progress.completed)}; nothing staged is published until it is approved. Run the same command again: it checks every staged version again and stages only the rest.`);
    error.progress = progress;
    error.cause = cause;
    throw error;
  }
  const settled = new Set([...published, ...processing.map(pkg => pkg.name)]);
  awaiting.sort((a, b) => order.indexOf(a.pkg) - order.indexOf(b.pkg));
  Object.assign(progress, {
    status: pending.length === 0 ? 'published' : dryRun && toStage.length > 0 ? 'planned' : awaiting.length > 0 ? 'awaiting-approval' : 'processing',
    awaitingApproval: awaiting.map(({ pkg, item }) => ({ package: pkg.name, version: pkg.version, tag: channel, stageId: item.id,
      shasum: hash(fs.readFileSync(path.join(bundle, pkg.tarball)), 'sha1'), ...(item.status ? { status: item.status } : {}) })),
    processing: processing.map(pkg => pkg.name),
    stranded: [...published].flatMap(name => (edges.get(name) ?? []).filter(dependency => !settled.has(dependency)).map(dependency => ({ package: name, dependency }))),
  });
  report(progress, { channel, version, log });
  return progress;
}
