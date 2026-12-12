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
//
// On a live network it is first deployed in the run that switches ContextGraphs
// to 10.1.0 (its entry flipped to `"deployed": false`), never by an earlier full
// deploy for something else: 051 queues the audited extras only in the run that
// first deploys this storage, so an early deploy would skip them at the switch.
const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const name = 'ContextGraphPublisherStorage';
  const live = hre.network.config.environment !== 'development';
  if (live && hre.helpers.inConfig(name) && !hre.helpers.isDeployed(name)) {
    throw new Error(
      `OT-RFC-76: ${name} holds every context graph's publisher list and must never be redeployed ` +
        `on ${hre.network.name}; restore "deployed": true for it in the deployments file.`,
    );
  }
  if (live && !hre.helpers.inConfig(name) && hre.helpers.isDeployed('ContextGraphs')) {
    console.log(
      `OT-RFC-76: ${name} waits for the ContextGraphs switch on ${hre.network.name} ` +
        `(set "deployed": false for ContextGraphs to switch); not deploying it now.`,
    );
    return;
  }
  await hre.helpers.deploy({
    newContractName: name,
  });
};

export default func;
func.tags = ['ContextGraphPublisherStorage', 'v10'];
func.dependencies = ['Hub'];
