import * as path from 'path';

import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { DeployFunction } from 'hardhat-deploy/types';

import { existingGraphFillCalls, loadExtraPublishers } from '../../utils/context-graph-publisher-fill';

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  await hre.helpers.deploy({
    newContractName: 'ContextGraphs',
  });

  // OT-RFC-76: the run that first deploys ContextGraphPublisherStorage (050a)
  // on a network registering contracts through the Hub batch (998) fills the
  // publisher lists of the existing graphs in that same transaction, after
  // initialize(), so no curated graph is ever without a list, and then closes
  // the fill. Later facade upgrades queue nothing: the fill is closed for good,
  // and queuing it again would revert the whole Hub transaction. A storage
  // deployed without a 10.1.0 facade fails loudly too (the old facade has no
  // fill). Development networks register and initialize at once and keep the
  // fill open for tests.
  const listsDeployedNow = hre.helpers.newContracts.some((c) => c.name === 'ContextGraphPublisherStorage');
  if (listsDeployedNow && hre.network.config.environment !== 'development') {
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
