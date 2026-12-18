import { resolve } from 'node:path';
import { prepareGate2RuntimeLaunchReceiptV1 } from './runtime-provenance.ts';
import type { PublicVmScenario } from './public-vm.ts';

/** Import the scenario only after the clean build and source checks. */
export async function launchPublicVm(
  runtime?: Parameters<typeof prepareGate2RuntimeLaunchReceiptV1>[1], scenario?: PublicVmScenario,
): Promise<void> {
  const receipt = prepareGate2RuntimeLaunchReceiptV1(resolve(import.meta.dirname, '../..'), runtime);
  await (await import('./public-vm.ts')).execute(receipt, scenario);
}
