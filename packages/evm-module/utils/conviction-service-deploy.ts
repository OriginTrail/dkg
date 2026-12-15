import { HardhatRuntimeEnvironment } from 'hardhat/types';

// Shared by the deploy steps of Conviction Account service spending
// (OT-RFC-27): 000 refuses a run that would keep a PublishingConviction or a
// StakingV10 these contracts cannot run on, keep a PublishingConviction or a
// ServiceSubscriptions, StakingV10 or StakingKPI the Hub does not name, leave a
// ServiceSubscriptions and a PublishingConviction that do not work together,
// leave a PublishingConviction 10.4.0 or later without the contracts it needs
// (from 10.5.0, a ServiceSubscriptions that takes the treasury fee),
// replace a ServiceSpendingStorage that holds base spends, leave a StakingV10
// or a StakingKPI that does not read it, leave a marketplace build that reads
// its settings from ParametersStorage beside one older than 10.1.0
// (`MARKETPLACE_SETTINGS_READERS`), or keep beside a ParametersStorage from
// 10.1.0 on a storage older than the one that reads its settings from it
// (`MARKETPLACE_SETTINGS_STORAGES`); 052d (ServiceSubscriptions) reads the
// PublishingConviction build a run leaves, and 052e (QueryInferenceStorage) the
// StakingKPI build a run keeps. `skipsServiceSpending` says where 000, 052c to
// 052g and 998b do nothing.

/**
 * The mainnet networks, by their Hardhat names, that run service spending and
 * the query/inference pool: Base and Gnosis. Each has its deployments file,
 * `deployments/<name>_contracts.json`.
 */
export const SERVICE_SPENDING_MAINNETS: readonly string[] = ['base_mainnet', 'gnosis_mainnet'];

/**
 * Whether this run leaves service spending and the query/inference pool out:
 * on a mainnet network not in `SERVICE_SPENDING_MAINNETS`, NeuroWeb mainnet
 * (`neuroweb_mainnet`) among them. There 052c to 052g deploy nothing, 000 reads
 * nothing and 998b sets nothing, so a deploy never registers these contracts.
 * Development networks, testnets, and Base and Gnosis mainnet run them all.
 */
export function skipsServiceSpending(hre: HardhatRuntimeEnvironment): boolean {
  return hre.network.config.environment === 'mainnet' && !SERVICE_SPENDING_MAINNETS.includes(hre.network.name);
}

/**
 * The marketplace builds that read their settings from `ParametersStorage`
 * (10.1.0 or later), by the version from which each does: λ and the batch
 * bounds (`QueryInferenceStorage`, `QueryInferenceSettlement`), the most
 * budgets per subscription and the subscription lead
 * (`ServiceSubscriptionsStorage`, `ServiceSubscriptions`,
 * `ServiceSubscriptionsWallet`), and the base-service cap per window
 * (`ServiceSpendingStorage`). Beside an older `ParametersStorage`, which has
 * none of these getters, each read reverts: every funding, every receipt batch,
 * and the storages' `batchState` and `maxBudgetsPerSubscription` views, which
 * nodes read.
 */
export const MARKETPLACE_SETTINGS_READERS: Readonly<Record<string, [number, number, number]>> = {
  QueryInferenceStorage: [1, 1, 0],
  QueryInferenceSettlement: [1, 1, 0],
  ServiceSubscriptionsStorage: [1, 3, 0],
  ServiceSubscriptions: [1, 5, 0],
  ServiceSubscriptionsWallet: [1, 1, 0],
  ServiceSpendingStorage: [1, 1, 0],
};

/**
 * The storages that kept marketplace settings of their own, each with the
 * version from which it reads them from `ParametersStorage` 10.1.0 instead.
 * Before it, `QueryInferenceStorage` keeps its own λ and batch bounds: nodes
 * read the bounds from its `batchState` view, and its `countReceipts` fixes each
 * epoch's λ. `ServiceSubscriptionsStorage` keeps its own budgets per
 * subscription, which nodes read from its `maxBudgetsPerSubscription` view.
 * `ServiceSpendingStorage` keeps its own base-service cap per window, which it
 * enforces. Beside a `ParametersStorage` from 10.1.0 on, an older one would
 * leave each such setting two sources: the builds of this release enforce
 * `ParametersStorage`'s, while the old storage reports, captures or enforces its
 * own.
 */
export const MARKETPLACE_SETTINGS_STORAGES: Readonly<Record<string, [number, number, number]>> = {
  QueryInferenceStorage: [1, 1, 0],
  ServiceSubscriptionsStorage: [1, 3, 0],
  ServiceSpendingStorage: [1, 1, 0],
};

/** Whether a `major.minor.patch` version is at least `minimum`. */
export function versionAtLeast(version: string, minimum: [number, number, number]): boolean {
  const parts = version.split('.').map((p) => Number.parseInt(p, 10));
  for (let i = 0; i < 3; i++) {
    const v = parts[i] === undefined || Number.isNaN(parts[i]) ? 0 : parts[i];
    if (v !== minimum[i]) return v > minimum[i];
  }
  return true;
}

/**
 * The address and on-chain version of `name` when this run reuses the
 * deployment the deployments file records (`deployed: true`), and undefined
 * when this run deploys it from this repository, at its current version: the
 * decision `hre.helpers.deploy` takes, known before `name`'s own step runs.
 */
export async function reusedDeployment(
  hre: HardhatRuntimeEnvironment,
  name: string,
): Promise<{ address: string; version: string } | undefined> {
  if (!hre.helpers.isDeployed(name)) return undefined;
  const address = hre.helpers.contractDeployments.contracts[name].evmAddress;
  const contract = await hre.ethers.getContractAt(name, address);
  return { address, version: await contract.version() };
}

/**
 * The version of the `name` build this checkout deploys: the `_VERSION` of its
 * source as compiled, read from the build info, so it is the version of the
 * bytecode a run deploys even if the source changed since the compile. Throws
 * when the build info is missing or holds no `_VERSION`.
 */
export async function checkoutVersion(hre: HardhatRuntimeEnvironment, name: string): Promise<string> {
  const artifact = await hre.artifacts.readArtifact(name);
  const buildInfo = await hre.artifacts.getBuildInfo(`${artifact.sourceName}:${artifact.contractName}`);
  const source = buildInfo?.input.sources[artifact.sourceName]?.content;
  const match = source === undefined ? null : /\bconstant\s+_VERSION\s*=\s*"([^"]+)"/.exec(source);
  if (!match) {
    throw new Error(
      `Cannot read the version of the ${name} build this run would deploy: ${artifact.sourceName} ` +
        `${source === undefined ? 'has no build info' : 'declares no _VERSION'}. Compile, and run the deploy again.`,
    );
  }
  return match[1];
}

/**
 * The version of `name` the Hub will name once this run's contracts are
 * registered, known before any step deploys: the on-chain version of the
 * recorded deployment, with its address, when this run reuses it
 * (`deployed: true`), and otherwise the version of the build this checkout
 * deploys, with no address.
 */
export async function versionAfterRun(
  hre: HardhatRuntimeEnvironment,
  name: string,
): Promise<{ version: string; address?: string }> {
  return (await reusedDeployment(hre, name)) ?? { version: await checkoutVersion(hre, name) };
}

/**
 * Refuse a reused `name` whose recorded address is not the one the Hub names.
 * The deployments file records it as deployed, but it is not registered: a
 * run printed its Hub transaction and it was not sent yet, or the transaction
 * failed. A later run judged by that record would leave the Hub naming another
 * contract, and could print a Hub transaction that registers its pair alone.
 * A failed read of the Hub is thrown as it is, not taken for a missing name.
 */
async function requireRegistered(hre: HardhatRuntimeEnvironment, name: string, address: string): Promise<void> {
  const hubAddress = recordedHub(hre);
  const registered = await hubNames(hre, name);
  if (registered !== undefined && registered.toLowerCase() === address.toLowerCase()) return;
  throw new Error(
    `deployments/${hre.network.name}_contracts.json records ${name} as deployed at ${address}, but ` +
      (hubAddress === undefined
        ? 'records no deployed Hub that could name it'
        : `the Hub ${hubAddress} ${registered === undefined ? `names no ${name}` : `names ${registered}`}`) +
      ': it is recorded and ' +
      'not registered. Send the Hub transaction the run that deployed it printed, or set ' +
      `contracts.${name}.deployed to false, so this run redeploys it, and run the deploy again.`,
  );
}

/**
 * The Hub the deployments file records as deployed (any value Helpers.isDeployed
 * takes for deployed), or undefined on a network that has none yet: there step
 * 001 deploys the first, after this check, and until then no Hub names anything.
 */
function recordedHub(hre: HardhatRuntimeEnvironment): string | undefined {
  const hub = hre.helpers.contractDeployments.contracts['Hub'] as { evmAddress?: string; deployed?: boolean } | undefined;
  return hub?.deployed && hub.evmAddress !== undefined ? hub.evmAddress : undefined;
}

/**
 * The address the Hub names `name` at now, or undefined where it names none, or
 * where the file records no deployed Hub (`recordedHub`), which reads nothing. A
 * failed read of the Hub is thrown as it is, not taken for a missing name.
 */
async function hubNames(hre: HardhatRuntimeEnvironment, name: string): Promise<string | undefined> {
  const hubAddress = recordedHub(hre);
  if (hubAddress === undefined) return undefined;
  const hub = await hre.ethers.getContractAt('Hub', hubAddress);
  return (await hub['isContract(string)'](name)) ? await hub.getContractAddress(name) : undefined;
}

/**
 * The address and on-chain version of the `name` the Hub names now, or
 * undefined where it names none.
 */
async function hubNamedVersion(
  hre: HardhatRuntimeEnvironment,
  name: string,
): Promise<{ address: string; version: string } | undefined> {
  const address = await hubNames(hre, name);
  if (address === undefined) return undefined;
  const contract = await hre.ethers.getContractAt(name, address);
  return { address, version: await contract.version() };
}

/**
 * The `PublishingConviction` the Hub names once this run's contracts are
 * registered: after 052b, the deployments file holds the one redeployed in
 * this run, or the one already registered.
 */
export async function publishingConvictionAfterRun(
  hre: HardhatRuntimeEnvironment,
): Promise<{ address: string; version: string }> {
  const address = hre.helpers.contractDeployments.contracts['PublishingConviction'].evmAddress;
  const publishingConviction = await hre.ethers.getContractAt('PublishingConviction', address);
  return { address, version: await publishingConviction.version() };
}

/**
 * Refuse a run that would keep a build service spending and the
 * query/inference pool cannot run on. It only reads. In a run of every step or
 * by any single tag it runs ahead of every deployment (000), so a refused run
 * has deployed nothing, and the corrected retry of every step registers all it
 * deploys.
 *   - `PublishingConviction` 10.1.x has `coverServiceCost` but books every
 *     account's whole allowance to the staker pool up front, so an account funding
 *     through it would be counted in both pools. A build older than 10.1.0 has
 *     no `coverServiceCost`, so account fundings revert until a build that has
 *     it is registered (052d notes it).
 *   - `ServiceSubscriptions` 1.3.0 or later lets an account scheduled in full
 *     opt in, and pays for its services from its top-up buffer through
 *     `PublishingConviction` 10.3.0 or later. Beside an older
 *     `PublishingConviction`, every funding of such an account reverts: 10.2.0
 *     refuses it as scheduled in full, and a build older than 10.1.0 has no
 *     `coverServiceCost`. So both are registered in the same run, by the same
 *     Hub transaction. For each, the version that counts is the recorded
 *     deployment's when this run reuses it (`deployed: true`), and the
 *     checkout's build otherwise.
 *   - `StakingV10` below 10.1.0 splits every node's epoch without the pool, so
 *     from activation on each epoch's share of the pool would stay in the vault
 *     for good.
 *   - `ServiceSubscriptions` 1.4.0 or later reads
 *     `PublishingConviction.serviceBaseRemaining`, which 10.4.0 added, in
 *     `currentWindowAllowance`, so beside an older `PublishingConviction` that
 *     view reverts for every account. The pair is registered together, as
 *     above.
 *   - `ServiceSubscriptions` 1.5.0 or later takes the protocol treasury fee
 *     of an account funding on the `feeBasis` that `PublishingConviction`
 *     10.5.0 or later returns with each spend, and needs that version, which
 *     also runs a service spend while a treasury is set. Beside 10.4.0, which
 *     returns no `feeBasis`, every account funding would revert. The pair is
 *     registered together, as above.
 *   - `PublishingConviction` 10.5.0 or later leaves the treasury fee of a
 *     service spend to the `ServiceSubscriptions` that calls it, so it needs
 *     1.5.0 or later: an older one would book a spend's whole cost while a
 *     treasury is set, and pay the treasury nothing.
 *   - `PublishingConviction` 10.4.0 or later lets an account scheduled in full
 *     spend its base on services, up to the cap that
 *     `ServiceSpendingStorage` (052g) holds, which records the spend as moved
 *     from the publishing pool. So it needs `ServiceSubscriptions` 1.4.0 or
 *     later, and a `StakingV10` and a `StakingKPI` from 10.2.0 on, which read
 *     each epoch's pool net of what the storage records. Below 10.2.0 a claim
 *     would pay the spend from the publishing pool as well as from the
 *     query/inference pool. The storage itself is deployed in the run (052g),
 *     or reused where the Hub names it.
 *   - A `ServiceSpendingStorage` is never replaced while it holds base
 *     spends, and the Hub never names one beside a `StakingV10` or `StakingKPI`
 *     older than 10.2.0: a new storage starts empty, and an older build does
 *     not read it, so either way every epoch its spends came from would pay
 *     them twice. So a recorded storage must be the one the Hub names, and is
 *     reused, or redeployed (`deployed: false`) only where it holds no base
 *     spends (`recordedSpendEpochs`); a storage the Hub names must be
 *     recorded; and a run that
 *     would leave either build below 10.2.0 is refused, whatever
 *     `PublishingConviction` it leaves, beside the storage the Hub names and
 *     also while it names none: 052g deploys and registers the first one in
 *     whichever run reaches it, and this check cannot tell whether this run
 *     does (a run by the `StakingV10` or `StakingKPI` tag does not).
 *   - A `PublishingConviction` from 10.4.0 on that the Hub names beside no
 *     storage, with none recorded, ran without the one it records spends in,
 *     which a deploy never leaves: a run that reaches 052b reaches 052g. The
 *     run is refused, whether it keeps that `PublishingConviction` or
 *     redeploys it: the storage it had is registered again, or, only where the
 *     network never had one, the deployments file says so, with the storage
 *     recorded at the zero address and `deployed: false`, and 052g deploys the
 *     first one. A storage recorded as deployed with no address is refused:
 *     the run would deploy none and register none.
 *   - A reused `PublishingConviction`, `ServiceSubscriptions`, `StakingV10` or
 *     `StakingKPI`, or a reused `ParametersStorage` from 10.1.0 on, the Hub
 *     does not name at its recorded address is recorded and not registered,
 *     so neither its version nor the pair says what the Hub will name.
 *   - Beside a `ParametersStorage` from 10.1.0 on, reused or deployed by the
 *     run, a reused storage older than the version that reads the marketplace
 *     settings from it (`MARKETPLACE_SETTINGS_STORAGES`) is refused: it keeps
 *     its own copy, so each setting would have two sources. A
 *     `QueryInferenceStorage` or `ServiceSubscriptionsStorage` is redeployed,
 *     which starts its state over. A `ServiceSpendingStorage` is redeployed
 *     too where it holds no base spends; one that holds some needs a migration
 *     that keeps them, which the deploy does not do. That check comes last,
 *     after every other.
 * Set the entry's `deployed` to false, so the run redeploys it (a
 * `ServiceSpendingStorage` excepted: each refusal says what to do), and
 * run the deploy again. It reads nothing on a mainnet network that
 * `skipsServiceSpending` names, where 052c to 052g deploy nothing, or on a
 * development network, where a run reuses nothing: step 001 clears the record,
 * which until then holds whatever file an earlier run left, at addresses where a
 * new chain has no code.
 */
export async function requireServiceSpendingBuilds(hre: HardhatRuntimeEnvironment): Promise<void> {
  if (skipsServiceSpending(hre) || hre.network.config.environment === 'development') return;

  const params = await requireMarketplaceSettings(hre);

  const publishing = await reusedDeployment(hre, 'PublishingConviction');
  if (publishing) await requireRegistered(hre, 'PublishingConviction', publishing.address);
  if (publishing && versionAtLeast(publishing.version, [10, 1, 0]) && !versionAtLeast(publishing.version, [10, 2, 0])) {
    throw new Error(
      `ServiceSubscriptions needs PublishingConviction 10.2.0 or later on ${hre.network.name}, but this run ` +
        `would leave ${publishing.version} at ${publishing.address}, which books every account's allowance to the staker ` +
        'pool up front, so an account funding would be counted twice. Set ' +
        `contracts.PublishingConviction.deployed to false in deployments/${hre.network.name}_contracts.json, ` +
        'so this run redeploys it, and run the deploy again.',
    );
  }

  const subscriptions = await versionAfterRun(hre, 'ServiceSubscriptions');
  if (subscriptions.address !== undefined) await requireRegistered(hre, 'ServiceSubscriptions', subscriptions.address);
  const publishingAfter: { version: string; address?: string } = publishing ?? {
    version: await checkoutVersion(hre, 'PublishingConviction'),
  };
  // ServiceSubscriptions 1.5.0 takes the treasury fee on the feeBasis PublishingConviction 10.5.0 returns, relying on it
  // to run while a treasury is set; 1.4.0 reads serviceBaseRemaining, which PublishingConviction 10.4.0 added; 1.3.0
  // lets an account scheduled in full opt in, which PublishingConviction 10.2.0 refuses to spend for.
  const takesFee = versionAtLeast(subscriptions.version, [1, 5, 0]);
  const reads = versionAtLeast(subscriptions.version, [1, 4, 0]);
  const neededPublishing: [number, number, number] | undefined = takesFee
    ? [10, 5, 0]
    : reads
      ? [10, 4, 0]
      : versionAtLeast(subscriptions.version, [1, 3, 0])
        ? [10, 3, 0]
        : undefined;
  if (neededPublishing !== undefined) {
    const after = publishingAfter;
    if (!versionAtLeast(after.version, neededPublishing)) {
      const where = (address?: string) => (address ? `the deployed ${address}` : "this checkout's build");
      const pair =
        `ServiceSubscriptions ${subscriptions.version} (${where(subscriptions.address)}) beside ` +
        `PublishingConviction ${after.version} (${where(after.address)})`;
      // Both reused, so both registered (checked above): the Hub names the pair already.
      const named = subscriptions.address !== undefined && after.address !== undefined;
      const why =
        takesFee && versionAtLeast(after.version, [10, 4, 0])
          ? named
            ? 'while a treasury is set every account funding reverts. '
            : 'While a treasury is set every account funding would revert. '
          : reads && versionAtLeast(after.version, [10, 3, 0])
            ? named
              ? 'its currentWindowAllowance reads serviceBaseRemaining, which that build lacks, so it reverts for every account. '
              : 'Its currentWindowAllowance would read serviceBaseRemaining, which that build lacks, so it would revert ' +
                'for every account. '
            : named
              ? 'an account scheduled in full can opt in, and every funding of its services reverts. '
              : 'An account scheduled in full could opt in, and every funding of its services would revert. ';
      throw new Error(
        `ServiceSubscriptions ${subscriptions.version} needs PublishingConviction ${neededPublishing.join('.')} or later ` +
          `on ${hre.network.name}, ` +
          (named ? `but the Hub already names ${pair}: ${why}` : `but this run would leave ${pair}. ${why}`) +
          (after.address
            ? `Set contracts.PublishingConviction.deployed to false in deployments/${hre.network.name}_contracts.json, ` +
              (named
                ? 'so this run redeploys it and its Hub transaction registers it, and run the deploy again.'
                : 'so this run redeploys it and registers both in the same Hub transaction, and run the deploy again.')
            : `Deploy from a checkout whose PublishingConviction is ${neededPublishing.join('.')} or later.`),
      );
    }
  }

  const staking = await reusedDeployment(hre, 'StakingV10');
  if (staking) await requireRegistered(hre, 'StakingV10', staking.address);
  if (staking && !versionAtLeast(staking.version, [10, 1, 0])) {
    throw new Error(
      `QueryInferenceStorage needs StakingV10 10.1.0 or later on ${hre.network.name}, but this run would keep ` +
        `${staking.version} at ${staking.address}, which splits every epoch without the query/inference pool, so ` +
        "each epoch's share of the pool stays in the vault for good. Set contracts.StakingV10.deployed to false in " +
        `deployments/${hre.network.name}_contracts.json, so this run redeploys it, and run the deploy again.`,
    );
  }

  const spending = await requireServiceSpendingReaders(hre, publishingAfter, subscriptions, staking);

  // Last, after every other check: unlike the other storages, it is redeployed only where it holds no base spends.
  const spendingFrom = MARKETPLACE_SETTINGS_STORAGES.ServiceSpendingStorage;
  if (
    spending?.version !== undefined &&
    versionAtLeast(params.version, [10, 1, 0]) &&
    !versionAtLeast(spending.version, spendingFrom)
  ) {
    const record = hre.helpers.contractDeployments.contracts['ServiceSpendingStorage'] as
      | { deploymentBlock?: unknown }
      | undefined;
    const held = await recordedSpendEpochs(hre, spending.address, record?.deploymentBlock);
    throw new Error(
      `This run would keep ServiceSpendingStorage ${spending.version} at ${spending.address} beside ` +
        `ParametersStorage ${params.version} (${params.address ? `the deployed ${params.address}` : "this checkout's build"}) ` +
        `on ${hre.network.name}. Before ${spendingFrom.join('.')} it keeps its own base-service cap per window, ` +
        "which it enforces, so ParametersStorage's cap, the one the deploy sets, would not apply on this network. " +
        (held.epochs.length === 0
          ? `It holds no base spends (read from epoch ${held.from} to ${held.to}), so a new one loses nothing: set ` +
            `contracts.ServiceSpendingStorage.deployed to false in deployments/${hre.network.name}_contracts.json, ` +
            'so this run redeploys it, and run the deploy again.'
          : `It holds base spends, in ${spendsIn(held)}. ${KEEPS_SPENDS} Moving them to a new one needs a ` +
            'migration that keeps them, which this deploy does not do, so this network cannot take ' +
            'ParametersStorage 10.1.0 until one does.'),
    );
  }
}

/**
 * Refuse a run that would leave a marketplace build that reads its settings from
 * `ParametersStorage` (`MARKETPLACE_SETTINGS_READERS`) beside a
 * `ParametersStorage` older than 10.1.0, which has none of them. Each version is
 * the one the Hub will name once the run's contracts are registered: a reused
 * deployment's, or this checkout's build. A `ParametersStorage` from 10.1.0 on
 * keeps every getter of the versions before it, so older builds run beside it.
 * A reused one must be the one the Hub names (`requireRegistered`): a run that
 * deployed it and stopped before its Hub transaction leaves it recorded and not
 * registered, and a later run judged by that record would leave the Hub naming
 * the older one beside the readers it registers.
 * Beside a `ParametersStorage` from 10.1.0 on, a reused `QueryInferenceStorage`
 * or `ServiceSubscriptionsStorage` older than the version that reads its
 * settings from there (`MARKETPLACE_SETTINGS_STORAGES`) is refused, with how
 * to redeploy each; a reused `ServiceSpendingStorage` is checked last, once its
 * record is (`requireServiceSpendingBuilds`). Returns the `ParametersStorage`
 * the Hub will name.
 */
async function requireMarketplaceSettings(
  hre: HardhatRuntimeEnvironment,
): Promise<{ version: string; address?: string }> {
  const params = await versionAfterRun(hre, 'ParametersStorage');
  const file = `deployments/${hre.network.name}_contracts.json`;
  if (versionAtLeast(params.version, [10, 1, 0])) {
    if (params.address !== undefined) await requireRegistered(hre, 'ParametersStorage', params.address);
    const kept: { name: string; address: string; version: string; from: [number, number, number] }[] = [];
    for (const [name, from] of Object.entries(MARKETPLACE_SETTINGS_STORAGES)) {
      if (name === 'ServiceSpendingStorage') continue;
      const reused = await reusedDeployment(hre, name);
      if (reused && !versionAtLeast(reused.version, from)) kept.push({ name, ...reused, from });
    }
    if (kept.length > 0) {
      const why: Record<string, string> = {
        QueryInferenceStorage:
          'nodes would read its own batch bounds from its batchState view, while a QueryInferenceSettlement from ' +
          "1.1.0 enforces ParametersStorage's, so they could build batches the settlement rejects, and its " +
          "countReceipts would fix each epoch's λ at its own value, not ParametersStorage's. ",
        ServiceSubscriptionsStorage:
          'nodes would read its own budgets per subscription from its maxBudgetsPerSubscription view, while a ' +
          "ServiceSubscriptions from 1.5.0 or a ServiceSubscriptionsWallet from 1.1.0 enforces ParametersStorage's. ",
      };
      throw new Error(
        `This run would keep ${kept.map((k) => `${k.name} ${k.version} at ${k.address}`).join(' and ')} beside ` +
          `ParametersStorage ${params.version} (${params.address ? `the deployed ${params.address}` : "this checkout's build"}) ` +
          `on ${hre.network.name}. ` +
          kept
            .map(
              (k) =>
                `Before ${k.from.join('.')}, ${k.name} keeps its own copy of settings ParametersStorage holds: ` +
                why[k.name],
            )
            .join('') +
          kept.map((k) => `Set contracts.${k.name}.deployed to false in ${file}, so this run redeploys it. `).join('') +
          `A redeployed storage starts its state over: none of what the kept one recorded carries over. Then run ` +
          'the deploy again.',
      );
    }
    return params;
  }
  const readers: string[] = [];
  for (const [name, from] of Object.entries(MARKETPLACE_SETTINGS_READERS)) {
    const after = await versionAfterRun(hre, name);
    if (versionAtLeast(after.version, from)) {
      readers.push(`${name} ${after.version} (${after.address ? `the deployed ${after.address}` : "this checkout's build"})`);
    }
  }
  if (readers.length === 0) return params;
  throw new Error(
    `This run would leave ${readers.join(', ')} beside ParametersStorage ${params.version}` +
      `${params.address ? ` at ${params.address}` : ''} on ${hre.network.name}. They read the marketplace settings ` +
      '(λ, the batch bounds, the budgets per subscription, the subscription lead and the base-service cap) from ' +
      'ParametersStorage 10.1.0 or later, so beside it every funding, every receipt batch and the batchState and ' +
      'maxBudgetsPerSubscription views nodes read would revert. ' +
      (params.address
        ? `Set contracts.ParametersStorage.deployed to false in ${file}, so this run redeploys it with the values of ` +
          'deployments/parameters.json, and run the deploy again.'
        : 'Deploy from a checkout whose ParametersStorage is 10.1.0 or later.'),
  );
}

/**
 * The rules of `PublishingConviction` 10.4.0 and of the
 * `ServiceSpendingStorage` it writes (see `requireServiceSpendingBuilds`).
 * The Hub names a storage now, or 052g deploys and registers the first one, in
 * this run or a later one, so no `StakingV10` or `StakingKPI` older than 10.2.0
 * is left in either case, and a `PublishingConviction` from 10.4.0 on is left
 * only beside a `ServiceSubscriptions` from 1.4.0 on. Each version is the one
 * the Hub will name once the run's contracts are registered; a reused
 * `StakingKPI`, as a reused `StakingV10`, must be the one the Hub names.
 */
async function requireServiceSpendingReaders(
  hre: HardhatRuntimeEnvironment,
  publishing: { version: string; address?: string },
  subscriptions: { version: string; address?: string },
  reusedStaking: { address: string; version: string } | undefined,
): Promise<{ address: string; version?: string } | undefined> {
  const file = `deployments/${hre.network.name}_contracts.json`;
  const where = (address?: string) => (address ? `the deployed ${address}` : "this checkout's build");
  // How to replace builds the run would leave too old: redeploy each recorded one, and deploy from a newer checkout
  // where the old one is this checkout's own build.
  const redeploy = (old: { name: string; after: { address?: string } }[]) =>
    old
      .filter((r) => r.after.address !== undefined)
      .map((r) => `Set contracts.${r.name}.deployed to false in ${file}, so this run redeploys it. `)
      .join('') +
    (old.some((r) => r.after.address === undefined)
      ? 'Deploy from a checkout whose builds are all at those versions or later.'
      : 'Then run the deploy again.');

  const kpi = await reusedDeployment(hre, 'StakingKPI');
  if (kpi) await requireRegistered(hre, 'StakingKPI', kpi.address);

  const storage = await requireServiceSpendingStorage(hre, publishing);
  const named = storage?.address;

  const stakingAfter: { version: string; address?: string } = reusedStaking ?? {
    version: await checkoutVersion(hre, 'StakingV10'),
  };
  const kpiAfter: { version: string; address?: string } = kpi ?? {
    version: await checkoutVersion(hre, 'StakingKPI'),
  };
  const readers = [
    { name: 'StakingV10', after: stakingAfter },
    { name: 'StakingKPI', after: kpiAfter },
  ];
  const old = readers.filter((r) => !versionAtLeast(r.after.version, [10, 2, 0]));

  if (named !== undefined && old.length > 0) {
    throw new Error(
      `The Hub on ${hre.network.name} names ServiceSpendingStorage ${named}, so StakingV10 and StakingKPI ` +
        'must be 10.2.0 or later there for good, but this run would leave ' +
        old.map((r) => `${r.name} ${r.after.version} (${where(r.after.address)})`).join(' and ') +
        `, which ${old.length > 1 ? 'do' : 'does'} not read it, so each epoch its spends came from would count in full: a ` +
        'StakingV10 would pay the spends recorded there twice, from the publishing pool and from the ' +
        'query/inference pool, and a StakingKPI would report more than a claim pays. ' +
        redeploy(old),
    );
  }

  if (versionAtLeast(publishing.version, [10, 4, 0])) {
    // From 10.5.0 the ServiceSubscriptions that calls it takes the treasury fee.
    const leavesFee = versionAtLeast(publishing.version, [10, 5, 0]);
    const feeUnpaid = leavesFee && !versionAtLeast(subscriptions.version, [1, 5, 0]);
    const missing = [
      ...(versionAtLeast(subscriptions.version, leavesFee ? [1, 5, 0] : [1, 4, 0])
        ? []
        : [{ name: 'ServiceSubscriptions', after: subscriptions, needs: leavesFee ? '1.5.0' : '1.4.0' }]),
      ...old.map((r) => ({ ...r, needs: '10.2.0' })),
    ];
    if (missing.length > 0) {
      throw new Error(
        `PublishingConviction ${publishing.version} (${where(publishing.address)}) needs ` +
          missing.map((m) => `${m.name} ${m.needs} or later`).join(', ') +
          ` on ${hre.network.name}, but this run would leave ` +
          missing.map((m) => `${m.name} ${m.after.version} (${where(m.after.address)})`).join(', ') +
          '. It lets an account scheduled in full spend its base on services up to the cap, and the storage records ' +
          'that spend as moved from the publishing pool, so a StakingV10 that does not read the storage would pay it ' +
          'twice, a StakingKPI that does not would report more than a claim pays, and a ServiceSubscriptions before ' +
          '1.4.0 would report no base for such an account. ' +
          (feeUnpaid
            ? 'From 10.5.0 it runs a service spend while a treasury is set and leaves the treasury fee to the ' +
              'ServiceSubscriptions that calls it, so one before 1.5.0 would book the whole cost and pay the ' +
              'treasury nothing. '
            : '') +
          redeploy(missing),
      );
    }
  }

  if (old.length > 0) {
    throw new Error(
      `The Hub on ${hre.network.name} names no ServiceSpendingStorage yet. 052g deploys the first one and ` +
        'registers it, in this run or a later one, and the Hub never names one beside a StakingV10 or StakingKPI ' +
        'older than 10.2.0, which do not read it: once a PublishingConviction from 10.4.0 on records spends there, ' +
        'each epoch they came from would count in full. So both come to 10.2.0 or later first, but this run would ' +
        'leave ' +
        old.map((r) => `${r.name} ${r.after.version} (${where(r.after.address)})`).join(' and ') +
        '. ' +
        redeploy(old),
    );
  }

  return storage;
}

/** Why a `ServiceSpendingStorage` that holds base spends is kept. */
const KEEPS_SPENDS =
  'A ServiceSpendingStorage is never replaced while it holds base spends: a new one starts empty, so every epoch ' +
  'those spends came from would pay them twice, from the publishing pool and from the query/inference pool.';

/**
 * The epochs for which the `ServiceSpendingStorage` at `address` holds base
 * spends (`epochServiceSpend`), read now, from the epoch its deployment block
 * falls in (`deploymentBlock`; from the first epoch where that is not known)
 * to the last one a spend recorded so far can reach. A spend is recorded
 * against the current billing window of a live account, from the epoch that
 * window closes in, the current one or the next, over the account's
 * `lockDurationEpochs` + 1 epochs, with one full share in each between the
 * first and the last (`PublishingMathLib.prorateActiveSink`). So a spend of at
 * least `lockDurationEpochs` wei holds a share two epochs after the current
 * one at the latest, and only a smaller one lands in its last epoch alone: the
 * reads end at the current epoch plus one plus the lock the `ParametersStorage`
 * the Hub names sets now, which misses no spend but such dust of an account
 * locked for longer. A spend recorded after these reads, before the run's Hub
 * transaction, is not seen.
 */
async function recordedSpendEpochs(
  hre: HardhatRuntimeEnvironment,
  address: string,
  deploymentBlock: unknown,
): Promise<{ from: number; to: number; epochs: number[] }> {
  const chronosAddress = await hubNames(hre, 'Chronos');
  const parametersAddress = await hubNames(hre, 'ParametersStorage');
  if (chronosAddress === undefined || parametersAddress === undefined) {
    throw new Error(
      `The Hub ${recordedHub(hre)} on ${hre.network.name} names no ` +
        `${chronosAddress === undefined ? 'Chronos' : 'ParametersStorage'}, so this run cannot read for which ` +
        `epochs ServiceSpendingStorage ${address} holds base spends, which a new one would lose. Have the Hub ` +
        'owner register it, and run the deploy again.',
    );
  }
  const chronos = await hre.ethers.getContractAt('Chronos', chronosAddress);
  const block =
    typeof deploymentBlock === 'number' && Number.isInteger(deploymentBlock) && deploymentBlock >= 0
      ? await hre.ethers.provider.getBlock(deploymentBlock)
      : null;
  const from = block ? Number(await chronos.epochAtTimestamp(block.timestamp)) : 1;
  const current = Number(await chronos.getCurrentEpoch());
  const parameters = await hre.ethers.getContractAt('ParametersStorage', parametersAddress);
  const to = current + 1 + Math.max(Number(await parameters.publishingConvictionEpochs()), 1);
  const storage = await hre.ethers.getContractAt('ServiceSpendingStorage', address);
  const epochs: number[] = [];
  // A few reads at a time, within a provider's rate limit.
  for (let first = from; first <= to; first += 20) {
    const batch = Array.from({ length: Math.min(20, to - first + 1) }, (_, i) => first + i);
    const spends = await Promise.all(batch.map((epoch) => storage.epochServiceSpend(epoch)));
    batch.forEach((epoch, i) => {
      if (BigInt(spends[i]) > 0n) epochs.push(epoch);
    });
  }
  return { from, to, epochs };
}

/** The epochs `recordedSpendEpochs` found base spends for, for a message. */
function spendsIn(held: { epochs: number[] }): string {
  const { epochs } = held;
  return epochs.length === 1
    ? `epoch ${epochs[0]}`
    : `${epochs.length} epochs, from ${epochs[0]} to ${epochs[epochs.length - 1]}`;
}

/**
 * The `ServiceSpendingStorage` the Hub names, with its version where this run
 * keeps it, checked against the deployments file; or undefined where the Hub
 * names none, and this run deploys the network's first (052g), or one in the
 * place of a recorded one the Hub names no more, or never did. The storage
 * holds every base spend recorded so far, and a new one starts empty, so it is
 * never replaced while it holds any:
 *   - a recorded storage must be the one the Hub names, and is reused; with
 *     `deployed: false` the run deploys a new one in its place, which is
 *     refused where it holds base spends (`recordedSpendEpochs`) or the Hub
 *     names another. One to keep that the Hub names no more, or not yet, is
 *     registered again by the Hub owner, or by the Hub transaction of the run
 *     that deployed it;
 *   - an entry with `deployed: true` and no address, or the zero address, is
 *     refused: the run would deploy none and register none;
 *   - a storage the Hub names and the file does not record is recorded, so the
 *     run reuses it;
 *   - where neither names one, a `PublishingConviction` from 10.4.0 on that the
 *     Hub names, whether the run keeps it or redeploys it, already ran without
 *     the storage it records spends in, which the deploy never leaves: the
 *     storage it had is registered again, or, only on a network that never had
 *     one, the file records that, the storage at the zero address with
 *     `deployed: false`, which a deploy never writes, and 052g deploys the
 *     first one. A run by a tag that does not reach 052g would otherwise leave
 *     it without one, and any other would register an empty one beside it.
 */
async function requireServiceSpendingStorage(
  hre: HardhatRuntimeEnvironment,
  publishing: { version: string; address?: string },
): Promise<{ address: string; version?: string } | undefined> {
  const name = 'ServiceSpendingStorage';
  const file = `deployments/${hre.network.name}_contracts.json`;
  // Undefined on a network with no Hub yet: none names anything, and nothing is read.
  const hubAddress = recordedHub(hre);
  const never = KEEPS_SPENDS;
  const record = hre.helpers.contractDeployments.contracts[name] as
    | { evmAddress?: string; deployed?: boolean; deploymentBlock?: unknown }
    | undefined;
  // No address, or the zero address: the entry records no storage.
  const noAddress = record?.evmAddress === undefined || /^0x0{40}$/i.test(record.evmAddress);
  const recorded = noAddress ? undefined : record?.evmAddress;
  const named = await hubNames(hre, name);

  // Any value Helpers.isDeployed takes for deployed: it reuses the recorded address, here none.
  if (record?.deployed && noAddress) {
    throw new Error(
      `${file} records ${name} with deployed ${JSON.stringify(record.deployed)} and ` +
        `${record.evmAddress === undefined ? 'no address' : `the zero address`}, so this run would deploy none ` +
        'and register none. ' +
        (named !== undefined
          ? `The Hub ${hubAddress} names ${named}: record it (contracts.${name}, at ${named}, deployed true), so this ` +
            'run reuses it, and run the deploy again.'
          : `${hubAddress === undefined ? `${file} records no deployed Hub, so none names one` : `The Hub ${hubAddress} names none`}. ` +
            'If this network had one, have the Hub owner register it again and ' +
            `record it (contracts.${name}, at its address, deployed true). Only if it never had one, record that: ` +
            `contracts.${name} with evmAddress 0x0000000000000000000000000000000000000000 and deployed false, so ` +
            '052g deploys the first one. Then run the deploy again.'),
    );
  }

  if (recorded !== undefined) {
    const namesAnother = named !== undefined && named.toLowerCase() !== recorded.toLowerCase();
    // With deployed false the run deploys a new one in its place, which loses what it holds: let through only where
    // it holds no base spends, and the Hub names it or none. With no Hub recorded, the run deploys a new Hub as well.
    if (!record?.deployed && !namesAnother) {
      if (hubAddress === undefined) return undefined;
      const held = await recordedSpendEpochs(hre, recorded, record?.deploymentBlock);
      if (held.epochs.length === 0) return named === undefined ? undefined : { address: named };
      throw new Error(
        `${file} records ${name} at ${recorded} with deployed false, so this run would deploy a new one in its ` +
          `place, but it holds base spends, in ${spendsIn(held)}. ${never} Moving them to a new one needs a ` +
          'migration that keeps them, which this deploy does not do. ' +
          (named === undefined
            ? `The Hub ${hubAddress} names no ${name}: have the Hub owner register it again ` +
              `(Hub.setContractAddress("${name}", ${recorded})), set contracts.${name}.deployed back to true, so ` +
              'this run reuses it, and run the deploy again.'
            : `Set contracts.${name}.deployed back to true, so this run reuses it, and run the deploy again.`),
      );
    }
    if (named === undefined || namesAnother) {
      throw new Error(
        `${file} records ${name} at ${recorded}, but ` +
          (hubAddress === undefined
            ? 'records no deployed Hub that could name it'
            : `the Hub ${hubAddress} ${named === undefined ? `names no ${name}` : `names ${named}`}`) +
          `. ${never} ` +
          (named === undefined
            ? 'Send the Hub transaction the run that deployed it printed, if it printed one and it was never sent, ' +
              `or have the Hub owner register it (Hub.setContractAddress("${name}", ${recorded})), and run the ` +
              'deploy again.'
            : `Record the one the Hub names (contracts.${name}, at ${named}, deployed true) if it holds the spends, ` +
              'or have the Hub owner name the recorded one again if that one does, and run the deploy again.'),
      );
    }
    const kept = await reusedDeployment(hre, name);
    return { address: recorded, version: kept?.version };
  }

  if (named !== undefined) {
    throw new Error(
      `The Hub on ${hre.network.name} names ${name} ${named}, and this run would deploy another and register it in ` +
        `its place. ${never} Record it in ${file} (contracts.${name}, at ${named}, deployed true), so this run ` +
        'reuses it, and run the deploy again.',
    );
  }

  // Neither names one. The PublishingConviction the Hub names now, whether this run keeps it (the Hub names a kept
  // one: requireRegistered) or redeploys it.
  const live =
    publishing.address !== undefined
      ? { address: publishing.address, version: publishing.version }
      : await hubNamedVersion(hre, 'PublishingConviction');
  // The file's word that this network never had one: the zero address with deployed false, which no deploy writes.
  const neverHadOne = record?.deployed === false && record.evmAddress !== undefined && noAddress;
  if (live !== undefined && versionAtLeast(live.version, [10, 4, 0]) && !neverHadOne) {
    throw new Error(
      `The Hub ${hubAddress} on ${hre.network.name} names PublishingConviction ${live.version} at ` +
        `${live.address}, which records the base spends of accounts scheduled in full in a ${name}, but it names ` +
        `no ${name}, and ${file} records none. ${never} On a network that runs service spending, a deploy ` +
        'registers a PublishingConviction from 10.4.0 on only together with its storage, so unless it was ' +
        'registered by hand, this network had one: have the Hub ' +
        `owner register it again and record it (contracts.${name}, at its address, deployed true), and run the ` +
        `deploy again. Only if this network never had one, say so in ${file}: record contracts.${name} with ` +
        'evmAddress 0x0000000000000000000000000000000000000000 and deployed false, and run the deploy again; 052g ' +
        'then deploys the first one.',
    );
  }

  return undefined;
}
