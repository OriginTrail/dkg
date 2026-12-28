import { HardhatRuntimeEnvironment } from 'hardhat/types';

// The Hub the deployments file records, and what it names: the reads that the
// deploy's checks of the marketplace contracts share
// (`conviction-service-deploy.ts`, `marketplace-storage-resets.ts`).

/**
 * The Hub the deployments file records as deployed (any value Helpers.isDeployed
 * takes for deployed), or undefined on a network that has none yet: there step
 * 001 deploys the first, after this check, and until then no Hub names anything.
 */
export function recordedHub(hre: HardhatRuntimeEnvironment): string | undefined {
  const hub = hre.helpers.contractDeployments.contracts['Hub'] as { evmAddress?: string; deployed?: boolean } | undefined;
  return hub?.deployed && hub.evmAddress !== undefined ? hub.evmAddress : undefined;
}

/**
 * The address the Hub names `name` at now, or undefined where it names none, or
 * where the file records no deployed Hub (`recordedHub`), which reads nothing. A
 * failed read of the Hub is thrown as it is, not taken for a missing name.
 */
export async function hubNames(hre: HardhatRuntimeEnvironment, name: string): Promise<string | undefined> {
  const hubAddress = recordedHub(hre);
  if (hubAddress === undefined) return undefined;
  const hub = await hre.ethers.getContractAt('Hub', hubAddress);
  return (await hub['isContract(string)'](name)) ? await hub.getContractAddress(name) : undefined;
}
