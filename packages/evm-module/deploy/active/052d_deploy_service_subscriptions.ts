import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { DeployFunction } from 'hardhat-deploy/types';

import {
  SERVICE_SPENDING_MAINNETS,
  publishingConvictionAfterRun,
  skipsServiceSpending,
  versionAtLeast,
} from '../../utils/conviction-service-deploy';

/**
 * V10 — deploys the two stateless contracts that fund subscriptions of one
 * epoch (OT-RFC-27):
 *   - `ServiceSubscriptions`, Conviction Account service spending: the owner's
 *     opt-in, buyer grants with the consent of both parties over one EIP-712
 *     digest, the owner's limit updates and revocations, and `fundFromAccount`
 *     and `topUpFromAccount`, which spend from the account's allowance through
 *     `PublishingConviction.coverServiceCost` and book the cost in
 *     `QueryInferenceStorage`, as a wallet subscription's value is booked, less
 *     the protocol treasury fee, which the vault pays to the treasury (1.5.0;
 *     0 while no treasury is set). `initialize()` wires
 *     `PublishingConvictionStorage`, `ServiceSubscriptionsStorage`, `Chronos`,
 *     `ParametersStorage`, `QueryInferenceStorage` and, from 1.5.0,
 *     `ConvictionStakingStorage` (the vault). `PublishingConviction` and
 *     `DKGPublishingConvictionNFT` are resolved from the Hub on every call, so
 *     either can be re-registered without re-initializing it.
 *   - `ServiceSubscriptionsWallet`, subscriptions funded from the buyer's
 *     wallet: `fundFromWallet` and `topUpFromWallet` move the whole value into
 *     the vault and book it in `QueryInferenceStorage`, less the protocol
 *     treasury fee, which the vault pays to the treasury (1.1.0; 0 while no
 *     treasury is set). `initialize()` wires the Token,
 *     `ConvictionStakingStorage` (the vault), `ServiceSubscriptionsStorage`,
 *     `QueryInferenceStorage`, `Chronos` and, from 1.1.0, `ParametersStorage`.
 *
 * Both record their subscriptions in `ServiceSubscriptionsStorage` (052c) and
 * read `QueryInferenceStorage` (052e), which is deployed first, so on
 * development, where each contract is initialized as it is deployed, both are
 * registered by then. Fundings from either start at the activation epoch of
 * `QueryInferenceStorage`.
 *
 * This `ServiceSubscriptions` (1.6.0) needs `PublishingConviction` 10.5.0 or
 * later, whose `coverServiceCost` books nothing to the staker pool, serves an
 * account scheduled in full and runs while a treasury is set, and whose
 * `serviceBaseRemaining` its `currentWindowAllowance` reads (10.4.0). 000
 * refuses a run that would leave the two apart: either without the other
 * leaves a set treasury's fee unpaid or every account funding refused. On a
 * network whose deployments file records an older `PublishingConviction`, set
 * that entry's `deployed` to false before the deploy run: the helper then
 * redeploys it (052b), and the same `Hub.setAndReinitializeContracts`
 * registers and initializes it with this contract and the storage, as the
 * repository upgrades any Hub-registered logic contract.
 *
 * An account that `PublishingConviction` 10.0.8 or 10.1.0 scheduled in full
 * opts in and pays for services from its top-up buffer, with
 * `PublishingConviction` 10.3.0 or later and `ServiceSubscriptions` 1.3.0 or
 * later, and from 10.4.0 and 1.4.0 from its current window's base too, up to
 * the cap of `ServiceSpendingStorage` (052g), 0 at deploy;
 * `PublishingConviction` 10.2.0 refuses its spends. 000 refuses a run that
 * would leave `ServiceSubscriptions` 1.3.0 or later beside an older
 * `PublishingConviction` than it needs.
 *
 * `ParametersStorage.protocolTreasury` switches the treasury fee on for these
 * contracts from `ServiceSubscriptions` 1.5.0 and `ServiceSubscriptionsWallet`
 * 1.1.0, with `PublishingConviction` 10.5.0. Under older builds it must stay
 * 0: while a treasury is wired they refuse every Conviction Account funding,
 * top-up and opt-in, and wallet subscriptions pay no fee.
 *
 * A run that would leave `PublishingConviction` 10.1.x is refused by 000: that
 * build has `coverServiceCost` but books every account's whole allowance to the
 * staker pool up front, so an account funding through it would be counted in
 * both pools. A build older than 10.1.0 has no `coverServiceCost`, so account
 * fundings revert until 10.5.0 is registered, and the script deploys with a
 * note, so other deploys go on.
 *
 * It is skipped where 052c is: on a mainnet network other than Base and Gnosis
 * (`skipsServiceSpending`).
 */
const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  if (skipsServiceSpending(hre)) {
    console.log(
      `[ServiceSubscriptions] ${hre.network.name}: Conviction Account service spending is not ` +
        `deployed on this mainnet network (only on ${SERVICE_SPENDING_MAINNETS.join(' and ')}), so this step, ` +
        'and ServiceSubscriptionsWallet with it, is skipped.',
    );
    return;
  }
  const after = await publishingConvictionAfterRun(hre);
  if (!versionAtLeast(after.version, [10, 1, 0])) {
    console.log(
      `[ServiceSubscriptions] ${hre.network.name} keeps PublishingConviction ${after.version}, which has no ` +
        'coverServiceCost. Account fundings stay off there: they revert until PublishingConviction 10.5.0 is ' +
        'registered.',
    );
  }

  await hre.helpers.deploy({
    newContractName: 'ServiceSubscriptions',
  });
  await hre.helpers.deploy({
    newContractName: 'ServiceSubscriptionsWallet',
  });
};

export default func;
func.tags = ['ServiceSubscriptions', 'ServiceSubscriptionsWallet', 'v10'];
func.dependencies = [
  'ServiceSpendingBuilds',
  'Hub',
  'Token',
  'ConvictionStakingStorage',
  'ServiceSubscriptionsStorage',
  'QueryInferenceStorage',
  'PublishingConvictionStorage',
  'PublishingConviction',
  'Chronos',
  'ParametersStorage',
];
