import * as path from 'path';

import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { DeployFunction } from 'hardhat-deploy/types';

import { existingGraphFillCalls, loadExtraPublishers } from '../../utils/context-graph-publisher-fill';

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const isNew = !hre.helpers.isDeployed('ContextGraphs');
  await hre.helpers.deploy({
    newContractName: 'ContextGraphs',
  });

  // OT-RFC-76: a new facade on a network that registers it through the Hub
  // batch (998) fills the publisher lists of the existing graphs in that same
  // transaction, after it is initialized, so no curated graph is ever without
  // a list, and then closes the fill. Development networks register and
  // initialize at once and keep the fill open for tests.
  if (isNew && hre.network.config.environment !== 'development') {
    const extras = loadExtraPublishers(
      path.join(__dirname, '..', '..', 'deployments', `${hre.network.name}_ot_rfc_76_extra_publishers.json`),
    );
    hre.helpers.setParametersEncodedData.push({
      contractName: 'ContextGraphs',
      encodedData: existingGraphFillCalls(hre.helpers.getAbi('ContextGraphs'), extras),
    });
  }
};

export default func;
func.tags = ['ContextGraphs', 'v10'];
func.dependencies = ['Hub', 'ContextGraphStorage', 'ContextGraphPublisherStorage'];
