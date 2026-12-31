#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mergePackageCoverage } from '../lib/merge-package-coverage.mjs';
import { sourceFingerprint, validateReceipts } from '../lib/coverage-artifacts.mjs';
import { checkPackageCoverage } from './check-coverage.mjs';
import { describeCoverageFailure, presentCoverageFailure } from './coverage-diagnostics.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const resultFile = path.join(root, 'coverage-results.json');
function readReceipts(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? readReceipts(file) : entry.name.endsWith('.coverage.json') ? [JSON.parse(fs.readFileSync(file, 'utf8'))] : [];
  });
}
let needs, activePackage;
try {
  fs.rmSync(resultFile, { force: true });
  needs = JSON.parse(process.env.NEEDS_JSON ?? '{}');
  const receipts = readReceipts(process.argv[2] ?? 'ci-test-results');
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const packages = validateReceipts(receipts, needs, { revision, fingerprint: (name) => sourceFingerprint(root, name) });
  const results = [];
  for (const name of packages) {
    activePackage = name;
    mergePackageCoverage(root, name, receipts);
    results.push(checkPackageCoverage(name, { base: process.env.COVERAGE_BASE || undefined }));
  }
  fs.writeFileSync(resultFile, JSON.stringify({
    revision, runId: process.env.GITHUB_RUN_ID, attempt: Number(process.env.GITHUB_RUN_ATTEMPT) || undefined,
    node: process.version, platform: process.platform,
    propertySeed: process.env.DKG_PROPERTY_SEED, propertyRuns: process.env.DKG_PROPERTY_RUNS, packages: results,
  }, null, 2) + '\n');
  console.log(`Verified full-source coverage for ${packages.length} selected packages.`);
} catch (error) {
  process.exitCode = 1;
  const failure = describeCoverageFailure(error, { needs, name: activePackage, base: process.env.COVERAGE_BASE });
  const { annotations, summary } = presentCoverageFailure(failure);
  if (process.env.GITHUB_ACTIONS === 'true') {
    for (const line of annotations) console.log(line);
  } else {
    console.error(`coverage merge: ${error.message}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}
