import { HardhatRuntimeEnvironment } from 'hardhat/types';

/**
 * The Hub's owner-only calls (`onlyOwnerOrMultiSigOwner`, also on the setters of
 * ParametersStorage) accept the Hub owner, or one of the owners a multisig Hub
 * owner reports through `getOwners()`. True when the deployer is one of them.
 */
export async function deployerMayCallHub(
  hre: HardhatRuntimeEnvironment,
  hubOwner: string,
  deployer: string,
): Promise<boolean> {
  if (hubOwner.toLowerCase() === deployer.toLowerCase()) return true;
  try {
    const multisig = await hre.ethers.getContractAt(
      ['function getOwners() view returns (address[])'],
      hubOwner,
    );
    const owners: string[] = await multisig.getOwners();
    return owners.some((o) => o.toLowerCase() === deployer.toLowerCase());
  } catch {
    // Not a multisig that reports its owners (an EOA, or another account).
    return false;
  }
}
