import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { DeployFunction } from 'hardhat-deploy/types';

import { publisherSwitchCalls } from '../../utils/context-graph-publisher-fill';

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  // OT-RFC-76: in the run that first deploys ContextGraphPublisherStorage
  // (050a), on a network that registers contracts through the Hub batch (998),
  // the network's audited extras (if any) go into that same transaction, after
  // initialize(), so those authors never lose the right to publish. The lists
  // of the other existing graphs are written after the switch, in bounded
  // batches (scripts/fill-context-graph-publishers.ts): no single transaction
  // can promise to fit them all, and until a graph's list is written the
  // facade checks its authors against the list the fill will write. Later
  // facade upgrades queue nothing. Development networks register and
  // initialize at once.
  const listsDeployedNow = hre.helpers.newContracts.some((c) => c.name === 'ContextGraphPublisherStorage');
  const calls = listsDeployedNow && hre.network.config.environment !== 'development' ? publisherSwitchCalls(hre) : [];
  await hre.helpers.deploy({ newContractName: 'ContextGraphs' });
  if (calls.length > 0) {
    hre.helpers.setParametersEncodedData.push({ contractName: 'ContextGraphs', encodedData: calls });
  }
};

export default func;
func.tags = ['ContextGraphs', 'v10'];
func.dependencies = ['Hub', 'ContextGraphStorage', 'ContextGraphPublisherStorage'];
