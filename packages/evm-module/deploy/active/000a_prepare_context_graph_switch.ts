import type { DeployFunction } from 'hardhat-deploy/types';

import { publisherSwitchCalls } from '../../utils/context-graph-publisher-fill';

// Deliberately untagged, like 998_initialize_contracts. A tagged deploy skips
// the Hub transaction, so 050a must refuse to stage a new store in such a run.
// Carry the validated calldata through to 051 to avoid reopening the input
// file after the deploy helper has already persisted the storage address.
const func: DeployFunction = async (hre) => {
  delete hre.helpers.publisherSwitchCalls;
  if (hre.network.config.environment === 'development') return;
  if (hre.helpers.isDeployed('ContextGraphs')) return;
  hre.helpers.publisherSwitchCalls = hre.helpers.inConfig('ContextGraphPublisherStorage')
    ? []
    : await publisherSwitchCalls(hre);
};

export default func;
