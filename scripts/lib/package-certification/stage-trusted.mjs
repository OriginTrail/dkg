// Staging from CI (`stage-certified`, run by
// .github/workflows/stage-npm-packages.yml) through npm trusted publishing. npm
// exchanges the job's OIDC token for a short-lived token that can stage one
// package, so no npm token exists. That token can neither list nor download
// what npm holds staged: this run compares what npm read from disk with the
// certified tarball, and release:verify-staged compares what npm holds, before
// a maintainer approves anything.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileIdentity, hash } from './bundle.mjs';
import { STAGE_ID, identity, npmStep, requireStagingTools, splitPublished, tagsOf } from './stage.mjs';

// What the trusted publisher of every package names on npmjs.com.
export const TRUSTED_PUBLISHER = Object.freeze({ repository: 'OriginTrail/dkg', workflow: 'stage-npm-packages.yml', environment: 'npm-staging' });
// The one tag CI stages with. No node updates from it: release:promote moves
// the tags nodes follow, by hand.
export const TRUSTED_CHANNEL = 'canary';
const OIDC_REQUEST = ['ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN'];

export function npmTrustedStage(registry, run, environment = process.env) {
  // GitHub lets every process of the job request an OIDC token. That leaves
  // this environment and goes to `npm stage publish` alone: npm's reads need no
  // token, and would exchange it for one that is not good for reading.
  const oidc = Object.fromEntries(OIDC_REQUEST.filter(name => environment[name] !== undefined).map(name => [name, environment[name]]));
  for (const name of OIDC_REQUEST) delete environment[name];
  // With --json npm prints `{ "<name>": { version, integrity, stageId, ... } }`,
  // the integrity being that of the bytes it read.
  const publish = async (pkg, tarball, channel, extra = [], options = {}) => {
    const printed = await run(['stage', 'publish', tarball, '--access', 'public', '--tag', channel, '--json', ...extra, ...(registry ? ['--registry', registry] : [])],
      { timeout: 30 * 60_000, env: oidc, ...options });
    try { return JSON.parse(printed)?.[pkg.name]; } catch { return undefined; }
  };
  return {
    node: process.versions.node,
    hasOidc: OIDC_REQUEST.every(name => oidc[name]),
    version: async () => (await run(['--version'])).trim(),
    // npm's own dry run: everything short of the upload, the token exchange
    // included. It fails here with ENEEDAUTH when npm gave no token.
    rehearse: (pkg, tarball, channel) => publish(pkg, tarball, channel, ['--dry-run', '--loglevel=warn'], { needsLogin: true }),
    stage: (pkg, tarball, channel) => publish(pkg, tarball, channel),
  };
}

const at = pkg => `${pkg.name}@${pkg.version}`;
const checkReported = (pkg, reported, advice = '') => assert.ok(reported?.version === pkg.version && reported.integrity === pkg.integrity,
  `npm did not report the certified tarball of ${at(pkg)}${advice}`);

// npm's dry run of every package, before the first one is staged. A package
// whose trusted publisher is missing or wrong would otherwise stop the run
// halfway, and only one of them would show at a time.
async function rehearse({ npm, toStage, tarball, channel }) {
  const refused = [];
  for (const pkg of toStage) {
    try { checkReported(pkg, await npmStep(`npm could not rehearse staging ${at(pkg)}`, () => npm.rehearse(pkg, tarball(pkg), channel))); }
    catch (error) {
      if (error.code !== 'ENEEDAUTH') throw error;
      refused.push(pkg.name);
    }
  }
  const { repository, workflow, environment } = TRUSTED_PUBLISHER;
  assert.ok(refused.length === 0, `This run staged nothing: npm does not let it stage ${refused.join(', ')}. On npmjs.com each package needs a trusted publisher for ${repository}, workflow ${workflow}, environment ${environment} (RELEASE_PROCESS.md, section 6b.1). If all of them have it, run the job again`);
}

function report({ status, planned, processing, awaitingApproval }, { channel, version, packageSetDigest, total, log }) {
  for (const name of processing) log(`${name}@${version} has the ${channel} tag, but npm does not show the version yet: an approval is still processing`);
  if (status === 'published') log(`Every package is published at ${version} with the certified bytes`);
  if (status === 'planned') log(`${planned.length} of ${total} packages to stage from package set ${packageSetDigest}`);
  if (awaitingApproval.length === 0) return;
  log(`${awaitingApproval.length} of ${total} packages of package set ${packageSetDigest} are staged with the ${channel} tag. None of them is public until a maintainer approves it:`);
  for (const item of awaitingApproval) log(`  ${item.package}@${item.version}  stage ${item.stageId ?? '(id not shown)'}  shasum ${item.shasum}`);
  log('Before approving them, run release:verify-staged with the packages of the release decision: it compares what npm holds with each certified tarball (RELEASE_PROCESS.md, section 6b).');
}

// Every read comes first, then npm's dry run of each package, then `recheck`,
// which verifies the certificate and package set again. The packages are staged
// in dependency order, so a run that stops partway leaves no package staged
// without its dependencies. The next run passes over what npm holds and stages
// the rest.
export async function stageTrusted({ state, order, channel, bundle, version, packageSetDigest, dryRun, npm, readTags, recheck, log }) {
  assert.ok(dryRun || npm.hasOidc, `Only the stage job of ${TRUSTED_PUBLISHER.workflow} can stage this way: it may request an OIDC token (id-token: write)`);
  await requireStagingTools(npm);
  const { published, pending } = splitPublished(state, order);
  const processing = [], toStage = [];
  for (const pkg of pending) ((await tagsOf(readTags, pkg))?.[channel] === pkg.version ? processing : toStage).push(pkg);
  const tarball = pkg => path.join(bundle, pkg.tarball);
  if (!dryRun) await rehearse({ npm, toStage, tarball, channel });
  await recheck();
  const describe = pkg => ({ package: pkg.name, tag: channel });
  const progress = { mode: 'publish', staged: true, trusted: true, dryRun, reused: [...published], completed: [], planned: toStage.map(describe),
    processing: processing.map(pkg => pkg.name), awaitingApproval: [] };
  const awaiting = (pkg, stageId) => progress.awaitingApproval.push({ ...describe(pkg), version: pkg.version,
    ...(STAGE_ID.test(stageId) ? { stageId } : {}), shasum: hash(fs.readFileSync(tarball(pkg)), 'sha1') });
  try {
    for (const pkg of toStage) {
      assert.deepEqual(fileIdentity(tarball(pkg)), identity(pkg), `tarball changed before staging: ${pkg.name}`);
      log(`${dryRun ? 'Would stage' : 'Staging'} ${at(pkg)} (${channel})`);
      if (dryRun) continue;
      let reported;
      try { reported = await npmStep(`npm could not stage ${at(pkg)}`, () => npm.stage(pkg, tarball(pkg), channel)); }
      catch (error) {
        // npm keeps one copy of a version and answers another with a conflict:
        // an earlier run staged this one, and release:verify-staged checks it.
        if (error.code !== 'E409') throw error;
        log(`npm already holds ${at(pkg)}, staged by an earlier run`);
        awaiting(pkg);
        continue;
      }
      progress.completed.push(describe(pkg));
      assert.deepEqual(fileIdentity(tarball(pkg)), identity(pkg), `tarball changed during staging: ${pkg.name}`);
      checkReported(pkg, reported, '. Do not approve it: reject its staged version on npmjs.com');
      awaiting(pkg, reported.stageId);
    }
  } catch (cause) {
    // The messages above carry npm's error code at most, never npm's output.
    const error = new Error(`Staging stopped: ${cause?.message ?? cause}. Staged in this run: ${JSON.stringify(progress.completed)}; nothing staged is public until it is approved. Approve nothing yet, and run the job again: it stages the rest.`);
    throw Object.assign(error, { progress, cause });
  }
  progress.status = pending.length === 0 ? 'published' : dryRun && toStage.length > 0 ? 'planned' : progress.awaitingApproval.length > 0 ? 'awaiting-approval' : 'processing';
  report(progress, { channel, version, packageSetDigest, total: order.length, log });
  return progress;
}
