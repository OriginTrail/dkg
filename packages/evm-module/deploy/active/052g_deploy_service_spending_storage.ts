import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { DeployFunction } from 'hardhat-deploy/types';

import { SERVICE_SPENDING_MAINNETS, skipsServiceSpending } from '../../utils/conviction-service-deploy';

/**
 * V10 — deploys `ServiceSpendingStorage` 1.0.0: what the Conviction Accounts
 * that `PublishingConviction` 10.0.8 or 10.1.0 booked in full up front spend on
 * services from their base allowance, epoch by epoch, and the cap per billing
 * window on that spend. `PublishingConviction` 10.4.0 records the spends, and
 * `StakingV10` and `StakingKPI` 10.2.0 read each epoch's publishing pool net of
 * them: that TRAC is paid from the query/inference pool instead.
 *
 * It is registered in the Hub's contract set. It has no `initialize()` and no
 * parameters in `deployments/parameters.json`: the cap is 0 when it deploys, so
 * such an account pays for services from its top-up buffer alone until the Hub
 * owner sets one (`setBaseServiceCapPerWindow`, `onlyHubOwner`, refused until
 * the Hub's `StakingV10` reads the storage). On a live network
 * `998_initialize_contracts.ts` registers it in the same
 * `Hub.setAndReinitializeContracts` as the contracts that read it; on
 * development the helper registers it at once. `PublishingConviction`,
 * `StakingV10` and `StakingKPI` read it from the Hub at each use, so the order of
 * the steps does not matter.
 *
 * It is never redeployed, replaced or dropped once deployed: a new one starts
 * empty, so every epoch the recorded spends came from would pay them twice. 000
 * refuses a run that would deploy another beside the one the Hub names or the
 * deployments file records, or redeploy the recorded one, and a run that would
 * leave a `StakingV10` or a `StakingKPI` older than 10.2.0 beside it, from its
 * first registration on.
 *
 * It is skipped where 052c is: on a mainnet network other than Base and Gnosis
 * (`skipsServiceSpending`), where no account pays for services.
 */
const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  if (skipsServiceSpending(hre)) {
    console.log(
      `[ServiceSpendingStorage] ${hre.network.name}: Conviction Account service spending is not ` +
        `deployed on this mainnet network (only on ${SERVICE_SPENDING_MAINNETS.join(' and ')}), so this step ` +
        'is skipped.',
    );
    return;
  }

  await hre.helpers.deploy({
    newContractName: 'ServiceSpendingStorage',
  });
};

export default func;
func.tags = ['ServiceSpendingStorage', 'v10'];
func.dependencies = ['ServiceSpendingBuilds', 'Hub', 'Chronos'];
