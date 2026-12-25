#!/usr/bin/env node
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateResolvedProfile } from './resolve-ci-profile.mjs';

/** One conversion at the runner boundary, shared by tests and coverage metadata. */
export function profileEnvironment(record) {
  validateResolvedProfile(record);
  return {
    DKG_PROPERTY_RUNS: String(record.requestedTrials), DKG_PROPERTY_SEED: String(record.seed),
    DKG_CI_PROFILE: record.profile, DKG_CI_SUBJECT: record.subject,
    PW_DEVNET_LOCAL: record.managedLocal ? '1' : '0',
  };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const env = profileEnvironment(JSON.parse(process.env.PROFILE_JSON || 'null'));
  if (env.DKG_CI_SUBJECT !== process.env.GITHUB_SHA) throw new Error('Execution profile does not match workflow commit');
  if (!process.env.GITHUB_ENV) throw new Error('Missing GITHUB_ENV');
  // Trial only: busy processes beside the tests until the job ends, two per core, and one where a browser and a network run too.
  const busy = availableParallelism() * (process.env.GITHUB_JOB === 'kosava-node-ui-e2e' ? 1 : 2);
  for (let i = 0; i < busy; i += 1) spawn(process.execPath, ['-e', 'for (;;);'], { detached: true, stdio: 'ignore' }).unref();
  console.log(`busy processes: ${busy}`);
  fs.appendFileSync(process.env.GITHUB_ENV, Object.entries(env).map(([key, value]) => `${key}=${value}\n`).join(''));
}
