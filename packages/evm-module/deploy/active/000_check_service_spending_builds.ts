import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { DeployFunction } from 'hardhat-deploy/types';

import { requireServiceSpendingBuilds } from '../../utils/conviction-service-deploy';

/**
 * V10 — refuses a run that would keep a `PublishingConviction` or a `StakingV10`
 * that service spending and the query/inference pool (OT-RFC-27) cannot run on,
 * keep a recorded `PublishingConviction`, `ServiceSubscriptions`, `StakingV10`,
 * `StakingKPI` or `ServiceSpendingStorage` the Hub does not name, leave
 * `ServiceSubscriptions` 1.3.0 or later beside a `PublishingConviction` older
 * than 10.3.0 (1.4.0 or later: older than 10.4.0), leave `PublishingConviction`
 * 10.4.0 or later beside a `ServiceSubscriptions` older than 1.4.0 or a
 * `StakingV10` or `StakingKPI` older than 10.2.0, run while the Hub names a
 * `PublishingConviction` 10.4.0 or later beside no
 * `ServiceSpendingStorage` (kept or redeployed, unless the deployments
 * file records that the network never had one), replace a
 * `ServiceSpendingStorage` that holds base spends, or one the file and the Hub
 * disagree on, or register none where the file records one
 * as deployed with no address, or leave a `StakingV10` or `StakingKPI` older
 * than 10.2.0 beside the one the Hub names, or while it names none, since 052g
 * registers the first one in whichever run reaches it, or leave a marketplace
 * build that reads its settings from `ParametersStorage` beside one older than
 * 10.1.0 (`MARKETPLACE_SETTINGS_READERS`), keep, beside one from 10.1.0 on, a
 * storage older than the version that reads its settings from there
 * (`MARKETPLACE_SETTINGS_STORAGES`), or start the state of a marketplace
 * storage the Hub names over (`MARKETPLACE_STORAGE_STATE`) on a mainnet
 * network, or elsewhere unless `DKG_MARKETPLACE_STATE_RESET` names the
 * network, a `ServiceSpendingStorage` only while it holds no base spends and
 * its effective cap is 0. 998 checks that last rule again right before the Hub
 * transaction. It only reads.
 *
 * `Helpers.deploy` records a new deployment at once, `deployed: true`, and holds
 * its Hub registration in memory until step 998. A step that refuses a run after
 * another step has deployed therefore strands that deployment: the retry reuses
 * it and never registers it, so the Hub keeps what it had, and the initializers
 * of step 998 revert on a name it does not hold. So this check runs ahead of
 * every deployment:
 *   - in a run of every step, as the first file;
 *   - in a run by any single tag: by the `v10` tag as the first file, and by a
 *     tag that reaches 052b, 052c, 052d, 052e, 052g or 055, the steps that need
 *     these builds, as the first dependency of each step that reaches them: 024,
 *     052, 052b, 052c, 052d, 052e, 052f, 052g, 053, 054, 055 and 998b. A tag
 *     that reaches none needs no check.
 * In a run by a comma-separated list of tags it need not: a step of an earlier
 * tag that reaches neither can deploy ahead of it, and a refusal then strands
 * that deployment.
 *
 * What each build would do is in `requireServiceSpendingBuilds`. The check is
 * skipped where 052c to 052g are, on a mainnet network other than Base and
 * Gnosis (`skipsServiceSpending`), and on a development network, where a run
 * reuses nothing.
 */
const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  await requireServiceSpendingBuilds(hre);
};

export default func;
func.tags = ['ServiceSpendingBuilds', 'v10'];
