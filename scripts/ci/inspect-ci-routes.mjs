// Advisory replay for the protected policy inspector. Neither the modules nor
// the path inventory come from the working tree or a pull request.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isProtectedHistoryComparison } from './trusted-controller-pins.mjs';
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

async function stagePlanner(directory, ref, readControllerFile) {
  if (!sha.test(ref)) throw new Error('controller requires an immutable revision');
  fs.mkdirSync(directory);
  for (const file of ['ci-delta.mjs', 'ci-routing.mjs']) {
    const name = `scripts/lib/${file}`;
    const data = await readControllerFile(name, ref);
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
  return pathToFileURL(path.join(directory, 'ci-delta.mjs')).href;
}

function selection(controller, file) {
  const plan = controller.planCi({
    eventName: 'pull_request', changeEntries: [{ status: 'M', paths: [file] }],
  });
  if (!controller.CI_LANES?.length || !controller.CI_LANES.every((lane) => typeof plan.lanes?.[lane] === 'boolean')
      || typeof plan.buildChecks !== 'boolean' || typeof plan.abiFreshnessRelevant !== 'boolean'
      || (plan.lanes.contracts && !plan.abiFreshnessRelevant)
      || !Array.isArray(plan.evmScopes) || new Set(plan.evmScopes).size !== plan.evmScopes.length
      || !plan.evmScopes.every((scope) => controller.EVM_SCOPES.includes(scope))) {
    throw new Error(`invalid CI routing plan for ${file}`);
  }
  return [
    ...controller.CI_LANES.filter((lane) => plan.lanes[lane]),
    ...plan.evmScopes.map((scope) => `evm:${scope}`),
    ...(controller.needsSharedBuild(plan) ? ['build'] : []),
    ...(plan.abiFreshnessRelevant ? ['abi-freshness'] : []),
  ];
}

// Keep the verified commit/tree pair private. Freshness sees its commit,
// and replay always receives the same protected tip, even if the branch moves.
export async function prepareCiRoutes(snapshot, get, readControllerFile) {
  const { pin } = snapshot.controller;
  const { provenance } = snapshot.checks;
  if (!sha.test(pin) || provenance.status !== 'pass') throw new Error('unverified controller pin');
  const source = provenance.details.protectedHistory;
  const head = await protectedTip(policy.controllerFreshnessBranch, get);
  return { revision: head.commit, inspect: () => inspectCiRoutes(pin, source, head, get, readControllerFile) };
}

async function inspectCiRoutes(pin, source, head, get, readControllerFile) {
  const history = source === policy.controllerFreshnessBranch ? head : await protectedTip(source, get);
  // Freshness may have fetched the bytes to inspect their IDs. Verify
  // ancestry and both planners before importing anything from those bytes.
  const compare = await get(`compare/${pin}...${history.commit}?per_page=1`);
  if (compare?.merge_base_commit?.sha !== pin || !isProtectedHistoryComparison(compare?.status)) {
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
    const pinnedUrl = await stagePlanner(path.join(directory, 'pin'), pin, readControllerFile);
    const currentUrl = pin === head.commit
      ? pinnedUrl
      : await stagePlanner(path.join(directory, 'protected'), head.commit, readControllerFile);
    const [active, current] = await Promise.all([import(pinnedUrl), import(currentUrl)]);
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
  const separate = omissions.some(({ missing }) => missing.includes('contracts') || missing.includes('abi-freshness'));
  const action = [
    'Use ci:full for Node/EVM checks only.',
    ...(separate ? ['Run full CI manually on the affected commit for Solidity coverage and ABI freshness, or wait for the corrected pin.'] : []),
    'Review the protected changes and rotate all four pins together.',
  ].join(' ');
  lines.push('', action, '', '| Changed file | Missing checks |', '|---|---|');
  const cell = (text) => text.replace(/[|`\r\n<>]/g, '_').slice(0, 300);
  for (const { file, missing } of omissions.slice(0, 100)) {
    lines.push(`| \`${cell(file)}\` | \`${cell(missing.join(', '))}\` |`);
  }
  if (omissions.length > 100) lines.push('', 'Showing the first 100 paths. The JSON report contains the full list.');
  return { lines, warning: `${omissions.length} of ${tested} paths miss checks with pin ${pinned}. ${action}` };
}
