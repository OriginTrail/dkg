import { resolve } from 'node:path';
import { readCleanRepositoryHead } from '../rfc64-persistence-lifecycle/evidence.js';
import {
  buildGate2RuntimeManifestV1, runGate2CleanRuntimeBuildV1,
} from './runtime-provenance.ts';
import type { PublicVmScenario } from './public-vm.ts';

const cleanRuntime = {
  readHead: readCleanRepositoryHead,
  build: runGate2CleanRuntimeBuildV1,
  manifest: buildGate2RuntimeManifestV1,
};

/** Import the scenario only after the clean build and source checks. */
export async function launchPublicVm(runtime = cleanRuntime, scenario?: PublicVmScenario): Promise<void> {
  const repoRoot = resolve(import.meta.dirname, '../..');
  const sourceCommit = runtime.readHead(repoRoot);
  runtime.build(repoRoot);
  if (runtime.readHead(repoRoot) !== sourceCommit) {
    throw new Error('RFC-64 M2 source HEAD changed during the clean runtime build');
  }
  const manifest = runtime.manifest(repoRoot, sourceCommit);
  if (manifest.sourceCommit !== sourceCommit) throw new Error('Gate 2 runtime manifest source mismatch');
  await (await import('./public-vm.ts')).execute(Object.freeze({ manifest, sourceCommit }), scenario);
}
