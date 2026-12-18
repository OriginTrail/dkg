import { resolve } from 'node:path';
import { prepareGate2RuntimeLaunchReceiptV1, type Gate2RuntimeLaunchReceiptV1 } from './runtime-provenance.ts';

const publicReceipts = new WeakSet<Readonly<Gate2RuntimeLaunchReceiptV1>>();

/** Only a one-use receipt produced by this launch can publish evidence. */
export function consumePublicVmReceipt(receipt: Readonly<Gate2RuntimeLaunchReceiptV1>) {
  if (!publicReceipts.delete(receipt)) throw new Error('Public VM requires its clean-build launcher');
}

/** Import the scenario only after the clean build and source checks. */
async function launch(run: (receipt: Readonly<Gate2RuntimeLaunchReceiptV1>) => Promise<void>) {
  const receipt = prepareGate2RuntimeLaunchReceiptV1(resolve(import.meta.dirname, '../..'));
  await run(receipt);
}

export async function launchPublicVm() {
  if (arguments.length) throw new Error('The clean-build launcher does not accept overrides');
  await launch(async receipt => {
    const { execute } = await import('./public-vm.ts');
    publicReceipts.add(receipt);
    try { await execute(receipt); }
    finally { publicReceipts.delete(receipt); }
  });
}

export function launchLive() {
  return launch(async receipt => (await import('./run.ts')).execute(receipt));
}
