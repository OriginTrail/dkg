import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { DeployFunction } from 'hardhat-deploy/types';

// OT-RFC-76: the per-graph publisher lists. ContextGraphs caches this contract
// in initialize(), so it must be registered before (or in the same Hub batch
// as) the facade. Only the live ContextGraphs facade can write it.
//
// It HOLDS STATE: every graph's publisher list. A redeploy would start from
// empty lists, and the one-time fill that 051 queues runs only with the first
// deployment. So on a network where it is already recorded, a deployments
// entry flipped to `"deployed": false` is refused instead of wiping the lists.
const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const name = 'ContextGraphPublisherStorage';
  if (
    hre.network.config.environment !== 'development' &&
    hre.helpers.inConfig(name) &&
    !hre.helpers.isDeployed(name)
  ) {
    throw new Error(
      `OT-RFC-76: ${name} holds every context graph's publisher list and must never be redeployed ` +
        `on ${hre.network.name}; restore "deployed": true for it in the deployments file.`,
    );
  }
  await hre.helpers.deploy({
    newContractName: name,
  });
};

export default func;
func.tags = ['ContextGraphPublisherStorage', 'v10'];
func.dependencies = ['Hub'];
