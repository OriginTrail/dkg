#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mergePackageCoverage } from '../lib/merge-package-coverage.mjs';
import { sourceFingerprint, validateReceipts } from '../lib/coverage-artifacts.mjs';
import { checkPackageCoverage } from './check-coverage.mjs';
import { describeCoverageFailure, presentCoverageFailure } from './coverage-diagnostics.mjs';

function readReceipts(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? readReceipts(file) : entry.name.endsWith('.coverage.json') ? [JSON.parse(fs.readFileSync(file, 'utf8'))] : [];
  });
}

export function mergeCoverage(root, directory) {
  const resultFile = path.join(root, 'coverage-results.json');
  let needs, activePackage;
  try {
    fs.rmSync(resultFile, { force: true });
    needs = JSON.parse(process.env.NEEDS_JSON ?? '{}');
    const receipts = readReceipts(directory);
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const packages = validateReceipts(receipts, needs, { revision, fingerprint: (name) => sourceFingerprint(root, name) });
    const results = [];
    for (const name of packages) {
      activePackage = name;
      mergePackageCoverage(root, name, receipts);
      results.push(checkPackageCoverage(name, { root, base: process.env.COVERAGE_BASE || undefined }));
    }
    fs.writeFileSync(resultFile, JSON.stringify({
      revision, runId: process.env.GITHUB_RUN_ID, attempt: Number(process.env.GITHUB_RUN_ATTEMPT) || undefined,
      node: process.version, platform: process.platform,
      propertySeed: process.env.DKG_PROPERTY_SEED, propertyRuns: process.env.DKG_PROPERTY_RUNS, packages: results,
    }, null, 2) + '\n');
    console.log(`Verified full-source coverage for ${packages.length} selected packages.`);
    return 0;
  } catch (error) {
    const failure = describeCoverageFailure(error, { needs, name: activePackage, base: process.env.COVERAGE_BASE });
    const { annotations, summary } = presentCoverageFailure(failure);
    if (process.env.GITHUB_ACTIONS === 'true') {
      for (const line of annotations) console.log(line);
    } else {
      console.error(`coverage merge: ${error.message}`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  process.exitCode = mergeCoverage(root, process.argv[2] ?? 'ci-test-results');
}
