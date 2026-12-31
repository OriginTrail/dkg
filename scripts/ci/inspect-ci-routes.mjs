// Advisory replay for the protected policy inspector. Neither the modules nor
// the path inventory come from the working tree or a pull request.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TESTNET_CANARY_ROLLOUT_POLICY as policy } from './validate-delta-rollout-ruleset.mjs';

const sha = /^[0-9a-f]{40}$/;

async function protectedTip(branch, get) {
  if (!policy.controllerBranches.includes(branch)) throw new Error('unexpected controller branch');
  const tip = await get(`branches/${branch}`);
  if (tip?.name !== branch || tip.protected !== true || !sha.test(tip.commit?.sha)
      || !sha.test(tip.commit.commit?.tree?.sha)) {
    throw new Error(`cannot verify protected ${branch} tip`);
  }
  return { commit: tip.commit.sha, tree: tip.commit.commit.tree.sha };
}

async function planner(directory, ref, get) {
  fs.mkdirSync(directory);
  for (const file of ['ci-delta.mjs', 'ci-routing.mjs']) {
    const name = `scripts/lib/${file}`;
    const data = await get(`contents/${name}?ref=${ref}`);
    if (data?.type !== 'file' || data.path !== name || data.encoding !== 'base64'
        || typeof data.content !== 'string' || !sha.test(data.sha)) {
      throw new Error(`invalid controller file ${name} at ${ref}`);
    }
    const bytes = Buffer.from(data.content, 'base64');
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (!bytes.length || bytes.length !== data.size || blob !== data.sha) {
      throw new Error(`invalid Git blob for ${name} at ${ref}`);
    }
    fs.writeFileSync(path.join(directory, file), bytes);
  }
  return import(pathToFileURL(path.join(directory, 'ci-delta.mjs')).href);
}

function selection(controller, file) {
  const plan = controller.planCi({
    eventName: 'pull_request', changeEntries: [{ status: 'M', paths: [file] }],
  });
  if (!controller.CI_LANES?.length || !controller.CI_LANES.every((lane) => typeof plan.lanes?.[lane] === 'boolean')
      || typeof plan.abiFreshnessRelevant !== 'boolean' || !Array.isArray(plan.evmScopes)
      || !plan.evmScopes.every((scope) => controller.EVM_SCOPES.includes(scope))) {
    throw new Error('invalid CI routing plan');
  }
  return [
    ...controller.CI_LANES.filter((lane) => plan.lanes[lane]),
    ...plan.evmScopes.map((scope) => `evm:${scope}`),
    ...(controller.needsSharedBuild(plan) ? ['build'] : []),
    ...(plan.abiFreshnessRelevant ? ['abi-freshness'] : []),
  ];
}

export async function inspectCiRoutes(snapshot, get) {
  const { pin } = snapshot.controller;
  const { provenance } = snapshot.checks;
  if (!sha.test(pin) || provenance.status !== 'pass') throw new Error('unverified controller pin');
  const branch = policy.controllerFreshnessBranch;
  const head = await protectedTip(branch, get);
  const source = provenance.details.protectedHistory;
  const history = source === branch ? head : await protectedTip(source, get);
  // Validate ancestry against an immutable, confirmed protected tip before
  // downloading either module. An untrusted pin must never reach import().
  const compare = await get(`compare/${pin}...${history.commit}?per_page=1`);
  if (compare?.merge_base_commit?.sha !== pin || !['ahead', 'identical'].includes(compare.status)) {
    throw new Error(`cannot verify ${pin} on protected ${source} history`);
  }
  const listing = await get(`git/trees/${head.tree}?recursive=1`);
  if (listing?.sha !== head.tree || listing.truncated !== false || !Array.isArray(listing.tree)) {
    throw new Error('incomplete protected path inventory');
  }
  if (listing.tree.some((entry) => !['tree', 'blob', 'commit'].includes(entry?.type))) {
    throw new Error('invalid protected tree entry');
  }
  const files = listing.tree.filter((entry) => entry.type !== 'tree').map((entry) => entry.path);
  if (!files.length || files.some((file) => typeof file !== 'string' || !file) || new Set(files).size !== files.length) {
    throw new Error('invalid protected path inventory');
  }

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-policy-'));
  try {
    const active = await planner(path.join(directory, 'pin'), pin, get);
    const current = pin === head.commit ? active : await planner(path.join(directory, 'protected'), head.commit, get);
    const omissions = [];
    for (const file of files) {
      const selected = new Set(selection(active, file));
      const missing = selection(current, file).filter((check) => !selected.has(check));
      if (missing.length) omissions.push({ file, missing });
    }
    return { revision: head.commit, tested: files.length, omissions };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

export function routeReport(routes, pinned) {
  const title = '### Single-file PR routing';
  if (routes.status === 'error') {
    return { lines: [title, '', '**Incomplete.** See the audit error.'], warning: `route replay failed: ${routes.error}` };
  }
  const { tested, revision, omissions } = routes.details;
  const lines = [title, '', `Compared \`${pinned}\` with \`${revision}\` across ${tested} tracked paths. ${omissions.length} paths would miss checks.`];
  if (!omissions.length) return { lines };
  const action = 'Use ci:full for affected PRs. Review the protected changes and rotate all four pins together.';
  lines.push('', action, '', '| Changed file | Missing checks |', '|---|---|');
  const cell = (text) => text.replace(/[|`\r\n<>]/g, '_').slice(0, 300);
  for (const { file, missing } of omissions.slice(0, 100)) {
    lines.push(`| \`${cell(file)}\` | \`${cell(missing.join(', '))}\` |`);
  }
  if (omissions.length > 100) lines.push('', 'Showing the first 100 paths. The JSON report contains the full list.');
  return { lines, warning: `${omissions.length} of ${tested} paths miss checks with pin ${pinned}. ${action}` };
}
