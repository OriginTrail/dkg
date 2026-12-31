// Verify the rehearsal's actual reports. A successful matrix alone cannot
// tell us whether all four shards or all three network suites were included.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateNode26Evidence } from '../lib/ci-results.mjs';
import { planJobs, readSuites } from '../lib/qa/devnet-suites.mjs';
import { rehearsalNetwork } from '../lib/qa/rehearsal-network.mjs';
import { checkMochaReport } from './check-mocha-report.mjs';

const suites = ['greenfield-10min', 'node-store-persistence', 'agent-restart-gossip'];

export function rehearsalSummary({ commit, head, attempt, needs, reports, now }) {
  const rows = [];
  const read = name => JSON.parse(readFileSync(join(reports, name), 'utf8'));
  const started = Number(needs.identity?.outputs?.started);
  const elapsed = now - started;
  const identity = /^[0-9a-f]{40}$/.test(commit) && head === commit && Number.isSafeInteger(attempt) && attempt > 0
    && needs.identity?.result === 'success' && needs.identity.outputs?.attempt === String(attempt)
    && Number.isSafeInteger(started) && started > 0 && elapsed >= 0;
  rows.push(['Commit and attempt', identity]);

  for (let shard = 1; shard <= 4; shard++) {
    let passed;
    try {
      passed = checkMochaReport(read(`rehearsal-${attempt}-${shard}/solidity-${shard}.json`)).passed;
    } catch {
      // Never echo arbitrary report contents into the job summary.
    }
    rows.push([`Hardhat ${shard}/4${passed ? ` (${passed} passed)` : ''}`, Boolean(passed)]);
  }
  rows.push(['Hardhat jobs', needs.solidity?.result === 'success']);

  let rpc = false;
  try {
    rpc = validateNode26Evidence(JSON.parse(needs.transport.outputs.evidence)).length === 0;
  } catch {
    // Missing or invalid RPC evidence.
  }
  rows.push(['Node 26 RPC transport', needs.transport?.result === 'success' && rpc]);

  let network;
  try {
    const plan = planJobs(readSuites(), { selection: suites.join(' ') });
    network = rehearsalNetwork(read('network-tests.json'), { plan, suites, commit, attempt });
  } catch {
    // Keep the other results visible even when the plan or report is unavailable.
  }
  rows.push(['Network jobs', needs.network?.result === 'success' && network?.passed === true]);
  rows.push(...(network?.results ?? suites.map(id => [id, false])));
  const passed = rows.every(([, ok]) => ok);
  const summary = [
    `## Integration rehearsal · ${passed ? 'PASS' : 'INCOMPLETE OR FAILED'}`,
    '', `Commit \`${commit}\` · attempt ${attempt} · ${identity ? `${elapsed}s since the identity check` : 'timing unavailable'}`, '',
    '| Required check | Result |', '|---|---|',
    ...rows.map(([name, ok]) => `| ${name} | ${ok ? 'PASS' : 'FAILED OR MISSING'} |`),
    '', 'Intermediate smoke checks only. This run cannot qualify a release or nightly.',
    'Excluded checks include coverage, full Node and EVM integration suites, browser tests, package certification, comprehensive devnet and the harness.', '',
  ].join('\n');
  return { passed, summary };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { passed, summary } = rehearsalSummary({
    commit: process.env.GITHUB_SHA, head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    attempt: Number(process.env.GITHUB_RUN_ATTEMPT), needs: JSON.parse(process.env.NEEDS_JSON),
    reports: process.argv[2], now: Math.floor(Date.now() / 1000),
  });
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
  if (!passed) process.exitCode = 1;
}
