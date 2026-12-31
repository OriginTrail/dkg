import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { DeployFunction } from 'hardhat-deploy/types';

import { SERVICE_SPENDING_MAINNETS, skipsServiceSpending } from '../../utils/conviction-service-deploy';

/**
 * V10 — deploys `ServiceSubscriptionsStorage` 1.3.0, the state store for
 * service subscriptions (OT-RFC-27): the opt-in switch per account, the buyer
 * grants and their usage, and the funded subscriptions of one epoch, from an
 * account or a wallet, with their budgets and top-ups. The money a subscription
 * brings is booked in `QueryInferenceStorage` (052e), not here.
 *
 * It keeps no setting: the most budgets per subscription is
 * `ParametersStorage`'s (003) since 1.3.0, and its `maxBudgetsPerSubscription`
 * view reads it from the Hub. So it has no `initialize()` and no entry in
 * `deployments/parameters.json`.
 *
 * It is registered in the Hub's contract set, never as an asset storage: its
 * mutators are `onlyContracts`, which reads the contract set. On a live network
 * `998_initialize_contracts.ts` registers it in the one
 * `Hub.setAndReinitializeContracts` of the run.
 *
 * Of the mainnet networks, only Base and Gnosis run it. On any other, NeuroWeb
 * mainnet among them, the step is skipped, as are 052d to 052f, so a deploy
 * there never registers these contracts (`skipsServiceSpending`).
 */
const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  if (skipsServiceSpending(hre)) {
    console.log(
      `[ServiceSubscriptionsStorage] ${hre.network.name}: Conviction Account service spending is not ` +
        `deployed on this mainnet network (only on ${SERVICE_SPENDING_MAINNETS.join(' and ')}), so this step ` +
        'is skipped.',
    );
    return;
  }

  await hre.helpers.deploy({
    newContractName: 'ServiceSubscriptionsStorage',
  });
};

export default func;
func.tags = ['ServiceSubscriptionsStorage', 'v10'];
func.dependencies = ['ServiceSpendingBuilds', 'Hub', 'ParametersStorage'];
