#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { prepareCiRoutes, routeReport } from './inspect-ci-routes.mjs';
import {
  CONTROLLER_POLICY_FILES,
  isProtectedHistoryComparison,
  validateTrustedControllerPins,
} from './trusted-controller-pins.mjs';
import {
  evaluateEffectiveDeltaRolloutRules,
  rulesetIdsRequiringDetails,
  TESTNET_CANARY_ROLLOUT_POLICY,
} from './validate-delta-rollout-ruleset.mjs';

const API_ROOT = 'https://api.github.com';
const API_PAGE_SIZE = 100;
const CHECK_STATUSES = new Set(['pass', 'fail', 'error', 'not-run']);

// A non-2xx GitHub API response. It carries the HTTP status because some
// callers read a status as an answer: a 404 for a controller file means the
// file is missing at that ref.
export class GitHubApiError extends Error {
  constructor(endpoint, status) {
    super(`GitHub API ${endpoint} returned ${status}`);
    this.name = 'GitHubApiError';
    this.status = status;
  }
}

async function githubRequest(endpoint, token) {
  const response = await fetch(`${API_ROOT}/${endpoint}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!response.ok) {
    throw new GitHubApiError(endpoint, response.status);
  }
  return response.json();
}

async function githubPaginatedArray(endpoint, token, requestJson) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const separator = endpoint.includes('?') ? '&' : '?';
    const pageItems = await requestJson(
      `${endpoint}${separator}per_page=${API_PAGE_SIZE}&page=${page}`,
      token,
    );
    if (!Array.isArray(pageItems)) {
      throw new Error(`GitHub API ${endpoint} returned a non-array page`);
    }
    items.push(...pageItems);
    if (pageItems.length < API_PAGE_SIZE) return items;
  }
}

function repositoryFile(filePath) {
  return {
    sourceName: filePath,
    source: fs.readFileSync(filePath, 'utf8'),
  };
}

function checkResult(status, details = null, error = null) {
  if (!CHECK_STATUSES.has(status)) throw new Error(`invalid CI policy check status: ${status}`);
  return {
    status,
    ...(details === null ? {} : { details }),
    ...(error === null ? {} : { error }),
  };
}

function emptySnapshot(policy = TESTNET_CANARY_ROLLOUT_POLICY) {
  return {
    version: 2,
    policy,
    controller: { pin: null },
    checks: {
      provenance: checkResult('not-run'),
      rollout: checkResult('not-run'),
      freshness: checkResult('not-run'),
    },
  };
}

function policyChecksPass(snapshot) {
  return snapshot.checks?.provenance?.status === 'pass'
    && snapshot.checks?.rollout?.status === 'pass';
}

export async function inspectCiPolicyProtections({
  workflows,
  token,
  requestJson = githubRequest,
  policy = TESTNET_CANARY_ROLLOUT_POLICY,
}) {
  const snapshot = emptySnapshot(policy);
  const { repository, branch, controllerBranches, controllerFreshnessBranch } = policy;

  try {
    const controllerModel = validateTrustedControllerPins(workflows, policy);
    snapshot.controller = {
      pin: controllerModel.ref,
      protectedBranches: controllerBranches,
      freshnessBranch: controllerFreshnessBranch,
    };
    const comparisons = await Promise.all(controllerBranches.map(async (protectedBranch) => {
      const compare = await requestJson(
        `repos/${repository}/compare/${encodeURIComponent(controllerModel.ref)}...${encodeURIComponent(protectedBranch)}`,
        token,
      );
      return { branch: protectedBranch, status: compare?.status ?? 'missing' };
    }));
    const protectedHistory = comparisons.find((comparison) => (
      isProtectedHistoryComparison(comparison.status)
    ));
    snapshot.checks.provenance = checkResult(
      protectedHistory ? 'pass' : 'fail',
      { comparisons, protectedHistory: protectedHistory?.branch ?? null },
    );
  } catch (error) {
    snapshot.checks.provenance = checkResult('error', null, error.message);
  }

  try {
    const effectiveRules = await githubPaginatedArray(
      `repos/${repository}/rules/branches/${encodeURIComponent(branch)}`,
      token,
      requestJson,
    );
    const effectiveRulesetIds = rulesetIdsRequiringDetails(effectiveRules);
    const rulesets = await Promise.all(effectiveRulesetIds.map((rulesetId) => (
      requestJson(`repos/${repository}/rulesets/${encodeURIComponent(rulesetId)}`, token)
    )));
    const evaluation = evaluateEffectiveDeltaRolloutRules({
      rules: effectiveRules,
      rulesets,
      policy,
    });
    snapshot.checks.rollout = checkResult(evaluation.ok ? 'pass' : 'fail', evaluation);
  } catch (error) {
    snapshot.checks.rollout = checkResult('error', null, error.message);
  }

  return snapshot;
}

// One reader per inspection. Cache the raw promise, including rejected reads:
// freshness records missing files as drift while replay requires valid bytes.
export function controllerFileReader(get) {
  const reads = new Map();
  const request = async (file, ref) => get(`contents/${file}?ref=${encodeURIComponent(ref)}`);
  return (file, ref) => {
    const key = `${file}\0${ref}`;
    if (!reads.has(key)) reads.set(key, request(file, ref));
    return reads.get(key);
  };
}

export async function inspectCiPolicyFreshness({
  inspection,
  revision,
  readControllerFile,
  token,
  requestJson = githubRequest,
}) {
  const snapshot = structuredClone(inspection);
  const { repository } = snapshot.policy ?? {};
  const { pin, freshnessBranch } = snapshot.controller ?? {};
  if (typeof repository !== 'string' || typeof pin !== 'string' || !pin || !freshnessBranch) {
    snapshot.checks.freshness = checkResult(
      'error',
      null,
      'policy inspection did not produce controller metadata',
    );
    return snapshot;
  }

  try {
    const read = readControllerFile ?? controllerFileReader((endpoint) => requestJson(`repos/${repository}/${endpoint}`, token));
    const controllerFiles = await Promise.all(CONTROLLER_POLICY_FILES.map(async (filePath) => {
      // A file missing at one ref (a controller file added after the pin) is
      // drift to report, not an inspection error.
      const blobSha = async (ref) => {
        let contents;
        try {
          contents = await read(filePath, ref);
        } catch (error) {
          if (error instanceof GitHubApiError && error.status === 404) return null;
          throw error;
        }
        if (typeof contents?.sha !== 'string') {
          throw new Error(`${filePath} contents response is missing a blob SHA`);
        }
        return contents.sha;
      };
      const [pinnedSha, currentSha] = await Promise.all([blobSha(pin), blobSha(revision ?? freshnessBranch)]);
      return {
        path: filePath,
        pinnedSha,
        currentSha,
        current: pinnedSha !== null && pinnedSha === currentSha,
      };
    }));
    const driftedFiles = controllerFiles
      .filter((file) => !file.current)
      .map((file) => file.path);
    snapshot.checks.freshness = checkResult(
      driftedFiles.length === 0 ? 'pass' : 'fail',
      { branch: freshnessBranch, revision, driftedFiles, files: controllerFiles },
    );
  } catch (error) {
    snapshot.checks.freshness = checkResult('error', null, error.message);
  }
  return snapshot;
}

export function parseCiPolicyArguments(argv) {
  const { values: options } = parseArgs({
    args: argv,
    options: {
      workflow: { type: 'string', multiple: true, default: [] },
      output: { type: 'string' },
      summary: { type: 'string' },
      routes: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });
  if (options.workflow.length === 0) throw new Error('at least one workflow is required');
  const { workflow: workflows, ...singleValueOptions } = options;
  return { ...singleValueOptions, workflows };
}

function writeSnapshot(filePath, snapshot) {
  if (filePath) fs.writeFileSync(filePath, `${JSON.stringify(snapshot, null, 2)}\n`);
}

export function renderCiPolicyReport(snapshot) {
  const warnings = [];
  const policy = snapshot.policy ?? TESTNET_CANARY_ROLLOUT_POLICY;
  const controller = snapshot.controller ?? {};
  const provenance = snapshot.checks?.provenance ?? checkResult('not-run');
  const freshness = snapshot.checks?.freshness ?? checkResult('not-run');
  const rollout = snapshot.checks?.rollout ?? checkResult('not-run');
  const pinned = typeof controller.pin === 'string' ? controller.pin.slice(0, 12) : '?';
  const protectedBranches = policy.controllerBranches?.join(' or ') ?? 'protected repository history';
  let controllerExpected = `protected ${protectedBranches} history`;
  let controllerStatus = '⚠ unable to inspect';

  if (provenance.status === 'error') {
    warnings.push(`trusted CI controller inspection failed: ${provenance.error}`);
  } else if (provenance.status === 'fail') {
    controllerStatus = '⚠ untrusted provenance';
    warnings.push(`trusted CI controller ${pinned} is not in protected ${protectedBranches} history`);
  } else if (provenance.status === 'pass') {
    if (freshness.status === 'not-run') {
      controllerStatus = '✓ protected';
    } else {
      controllerExpected = `${policy.controllerFreshnessBranch} policy tree`;
      if (freshness.status === 'pass') {
        controllerStatus = '✓ current';
      } else if (freshness.status === 'fail') {
        controllerStatus = '⚠ policy drift';
        warnings.push(`trusted CI controller ${pinned} differs from ${policy.controllerFreshnessBranch}`);
      } else {
        warnings.push(`trusted CI controller freshness inspection failed: ${freshness.error}`);
      }
    }
  } else {
    warnings.push('trusted CI controller inspection did not run');
  }

  let safeguardsPinned = '?';
  let safeguardsStatus = '⚠ unable to inspect';
  if (rollout.status === 'pass') {
    safeguardsPinned = 'active ruleset';
    safeguardsStatus = '✓ current';
  } else if (rollout.status === 'fail') {
    safeguardsStatus = '⚠ safeguards missing';
    warnings.push(`${policy.label} missing: ${rollout.details.missing.join(', ')}`);
  } else if (rollout.status === 'error') {
    warnings.push(`${policy.label} inspection failed: ${rollout.error}`);
  } else {
    warnings.push(`${policy.label} inspection did not run`);
  }

  const routes = snapshot.checks?.routes && routeReport(snapshot.checks.routes, pinned);
  if (routes?.warning) warnings.push(routes.warning);
  const markdown = [
    '## Protected CI policy',
    '',
    '| Component | Pinned | Expected upstream | Status |',
    '|-----------|--------|-------------------|--------|',
    `| trusted CI controller | \`${pinned}\` | \`${controllerExpected}\` | ${controllerStatus} |`,
    `| ${policy.label} | \`${safeguardsPinned}\` | \`${policy.expected}\` | ${safeguardsStatus} |`,
    '',
    ...(routes ? [...routes.lines, ''] : []),
  ].join('\n');
  return { markdown, warnings };
}

function writePolicySummary(filePath, snapshot) {
  if (!filePath && !snapshot.checks.routes) return;
  const report = renderCiPolicyReport(snapshot);
  if (filePath) fs.appendFileSync(filePath, report.markdown);
  else console.log(report.markdown);
  for (const warning of report.warnings) {
    const message = warning.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
    console.log(`::warning title=CI policy inspection::${message}`);
  }
}

function policyFailureSummary(snapshot) {
  return ['provenance', 'rollout'].flatMap((name) => {
    const result = snapshot.checks[name];
    if (result.status === 'pass') return [];
    if (result.status === 'error') return [`${name}: ${result.error}`];
    if (name === 'rollout') return result.details.missing;
    return [`${name}: not in protected history`];
  }).join(', ');
}

export async function runCiPolicyInspector(argv, { token = process.env.GH_TOKEN, requestJson } = {}) {
  let options;
  try {
    options = parseCiPolicyArguments(argv);
  } catch (error) {
    console.error(`ci-policy-inspection: ${error.message}`);
    return 2;
  }

  try {
    const workflows = options.workflows.map(repositoryFile);
    let snapshot;
    if (!token) {
      snapshot = emptySnapshot();
      snapshot.checks.provenance = checkResult('error', null, 'GH_TOKEN is required');
      snapshot.checks.rollout = checkResult('error', null, 'GH_TOKEN is required');
    } else {
      snapshot = await inspectCiPolicyProtections({ workflows, token, requestJson });
    }
    if (!options.routes) {
      snapshot = await inspectCiPolicyFreshness({ inspection: snapshot, token, requestJson });
    } else {
      try {
        const get = (endpoint) => (requestJson ?? githubRequest)(`repos/${snapshot.policy.repository}/${endpoint}`, token);
        const readControllerFile = controllerFileReader(get);
        const replay = await prepareCiRoutes(snapshot, get, readControllerFile);
        snapshot = await inspectCiPolicyFreshness({ inspection: snapshot, revision: replay.revision, readControllerFile });
        if (snapshot.checks.freshness.status === 'error') {
          throw new Error(`incomplete controller evidence: ${snapshot.checks.freshness.error}`);
        }
        // Content drift can be replayed. A missing entry point or gate leaves
        // the controller incomplete, even if both planner modules exist.
        for (const { path, pinnedSha, currentSha } of snapshot.checks.freshness.details.files) {
          if (pinnedSha === null || currentSha === null) {
            throw new Error(`incomplete controller evidence: ${path} missing (404) at ${pinnedSha === null ? snapshot.controller.pin : replay.revision}`);
          }
          if (![pinnedSha, currentSha].every(value => /^[0-9a-f]{40}$/.test(value))) {
            throw new Error(`incomplete controller evidence: invalid blob SHA for ${path}`);
          }
        }
        const details = await replay.inspect();
        snapshot.checks.routes = checkResult(details.omissions.length ? 'fail' : 'pass', details);
      } catch (error) {
        snapshot.checks.routes = checkResult('error', null, error.message);
        if (snapshot.checks.freshness.status === 'not-run') snapshot.checks.freshness = checkResult('error', null, error.message);
      }
    }
    writeSnapshot(options.output, snapshot);
    writePolicySummary(options.summary, snapshot);
    if (snapshot.checks.routes?.status === 'error') return 1;
    if (!policyChecksPass(snapshot)) {
      console.error(`ci-policy-inspection: report detected issues: ${policyFailureSummary(snapshot)}`);
    } else {
      console.log(`CI policy safeguards verified for ${snapshot.policy.branch}`);
    }
    return 0;
  } catch (error) {
    console.error(`ci-policy-inspection: ${error.message}`);
    return options.routes ? 1 : 0;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (invokedPath === import.meta.url) {
  process.exitCode = await runCiPolicyInspector(process.argv.slice(2));
}
