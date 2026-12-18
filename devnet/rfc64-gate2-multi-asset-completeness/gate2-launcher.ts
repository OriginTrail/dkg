import { resolve } from 'node:path';
import { prepareGate2RuntimeLaunchReceiptV1, type Gate2RuntimeLaunchReceiptV1 } from './runtime-provenance.ts';
import type { PublicVmScenario } from './public-vm.ts';

type BuildRuntime = Parameters<typeof prepareGate2RuntimeLaunchReceiptV1>[1];

/** Import the scenario only after the clean build and source checks. */
async function launch(run: (receipt: Readonly<Gate2RuntimeLaunchReceiptV1>) => Promise<void>, runtime?: BuildRuntime) {
  const receipt = prepareGate2RuntimeLaunchReceiptV1(resolve(import.meta.dirname, '../..'), runtime);
  await run(receipt);
}

export function launchPublicVm(runtime?: BuildRuntime, scenario?: PublicVmScenario) {
  return launch(async receipt => (await import('./public-vm.ts')).execute(receipt, scenario), runtime);
}

export function launchLive() {
  return launch(async receipt => (await import('./run.ts')).execute(receipt));
}
