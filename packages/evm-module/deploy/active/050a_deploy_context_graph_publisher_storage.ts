import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { DeployFunction } from 'hardhat-deploy/types';

// OT-RFC-76: the per-graph publisher lists. ContextGraphs caches this contract
// in initialize(), so it must be registered before (or in the same Hub batch
// as) the facade. Only the live ContextGraphs facade can write it.
const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  await hre.helpers.deploy({
    newContractName: 'ContextGraphPublisherStorage',
  });
};

export default func;
func.tags = ['ContextGraphPublisherStorage', 'v10'];
func.dependencies = ['Hub'];
