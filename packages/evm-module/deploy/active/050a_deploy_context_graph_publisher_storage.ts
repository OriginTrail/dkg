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
  if (live) {
    // A deployment record is written before 998 runs. It can be stale in
    // either direction. Never replace an existing store, or mistake a
    // staged deployment for a successful Hub registration.
    const contracts = hre.helpers.contractDeployments.contracts;
    const hubAddress = contracts.Hub?.evmAddress ?? (await hre.deployments.get('Hub')).address;
    const hub = await hre.ethers.getContractAt('Hub', hubAddress);
    const recorded = contracts[name]?.evmAddress;
    if (await hub['isContract(string)'](name)) {
      const registered = await hub.getContractAddress(name);
      if (!recorded || registered.toLowerCase() !== recorded.toLowerCase()) {
        throw new Error(
          `OT-RFC-76: Hub ${hubAddress} already registers ${name} at ${registered}. ` +
            'Reconcile the deployment file with the live Hub before continuing.',
        );
      }
    } else if (hre.helpers.inConfig(name)) {
      // Only the full preflight can have verified and queued this staged store.
      if (hre.helpers.publisherSwitchCalls !== undefined && hre.helpers.newContracts.some(
        (c) => c.name === name && String(c.addr).toLowerCase() === recorded?.toLowerCase(),
      )) return;
      throw new Error(
        `OT-RFC-76: pending cutover. ${name} is recorded at ${recorded} but absent from Hub ${hubAddress}. ` +
          'Reconcile the staged contracts and the original 998 batch, including the audited extras, before retrying.',
      );
    } else if (hre.helpers.isDeployed('ContextGraphs')) {
      console.log(`OT-RFC-76: ${name} waits for the ContextGraphs switch on ${hre.network.name}.`);
      return;
    } else if (hre.helpers.publisherSwitchCalls === undefined) {
      throw new Error('OT-RFC-76: run a full deploy without --tags so the publisher switch includes KAL and Hub step 998.');
    }
  }
  await hre.helpers.deploy({
    newContractName: name,
  });
};

export default func;
func.tags = ['ContextGraphPublisherStorage', 'v10'];
func.dependencies = ['Hub'];
