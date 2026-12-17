// Unit tests for the deploy steps of subscriptions (OT-RFC-27) and for
// the Hub transaction step they end in:
//   - skipsServiceSpending in utils/conviction-service-deploy.ts: of the
//     mainnet networks, Base and Gnosis run these steps, and every other one,
//     NeuroWeb mainnet among them, skips them;
//   - deploy/active/000_check_service_spending_builds.ts, which refuses, ahead
//     of every deployment of a run of every step or by any single tag, to keep a
//     PublishingConviction 10.1.x, which would count an account funding twice, to
//     leave ServiceSubscriptions 1.3.0 or later beside a PublishingConviction
//     older than 10.3.0, which would refuse every funding of an account scheduled
//     in full (1.4.0 or later: older than 10.4.0, whose serviceBaseRemaining it
//     reads; 1.5.0 or later: older than 10.5.0, which refuses every account
//     funding while a treasury is set), to keep a StakingV10 below 10.1.0,
//     which would split every epoch without the pool, to leave
//     PublishingConviction 10.4.0 or later beside a ServiceSubscriptions older
//     than 1.4.0 (10.5.0 or later: older than 1.5.0, which would pay a set
//     treasury nothing) or a StakingV10 or StakingKPI older than 10.2.0,
//     which would pay a base service spend twice, to keep a
//     recorded StakingV10 or StakingKPI the Hub does not name, or a
//     PublishingConviction 10.4.0 or later the Hub names beside no
//     ServiceSpendingStorage, to redeploy or replace that storage, or to
//     leave a StakingV10 or StakingKPI older than 10.2.0 beside it or while the
//     Hub names none, so such a refused run strands nothing, and to start the
//     state of a marketplace storage the Hub names over, but on a network that
//     is not a mainnet one where DKG_MARKETPLACE_STATE_RESET names it, a
//     ServiceSpendingStorage only behind the write barrier of a cap of 0;
//   - deploy/active/052c_deploy_service_subscriptions_storage.ts, which deploys
//     ServiceSubscriptionsStorage and sets its parameters everywhere but on a
//     mainnet network other than Base and Gnosis;
//   - deploy/active/052d_deploy_service_subscriptions.ts, which deploys
//     ServiceSubscriptions and ServiceSubscriptionsWallet;
//   - deploy/active/052e_deploy_query_inference_storage.ts, which deploys the
//     storage and warns loudly against a StakingKPI below 10.1.0;
//   - deploy/active/052f_deploy_query_inference_settlement.ts, which deploys
//     QueryInferenceSettlement everywhere but on a mainnet network other than
//     Base and Gnosis;
//   - deploy/active/052g_deploy_service_spending_storage.ts, which
//     deploys ServiceSpendingStorage everywhere but on a mainnet network
//     other than Base and Gnosis, with no parameters of its own;
//   - deploy/active/998_initialize_contracts.ts, which prints the
//     Hub.setAndReinitializeContracts transaction, decoded, and sends it, with
//     its hash and block, only when the deployer may, and otherwise leaves it
//     for the Hub owner to send, and first checks again that a storage it
//     would start over may be, its write barrier included;
//   - deploy/active/998b_activate_query_inference.ts, which sets the
//     activation epoch to the deployment epoch on development only, once
//     every contract is registered and initialized.
// These paths run only on live networks, so each script is exercised here in
// isolation against a mocked HRE, as deploy-998a-registration-deposit.test.ts
// does: no chain, no real deploy.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { expect } from 'chai';
import { ethers, Interface } from 'ethers';
import hardhat from 'hardhat';
import { DeployFunction } from 'hardhat-deploy/types';
import { BuildInfo } from 'hardhat/types';

import checkBuilds from '../deploy/active/000_check_service_spending_builds';
import deployStorage from '../deploy/active/052c_deploy_service_subscriptions_storage';
import deployServiceSubscriptions from '../deploy/active/052d_deploy_service_subscriptions';
import deployQueryInferenceStorage from '../deploy/active/052e_deploy_query_inference_storage';
import deployQueryInferenceSettlement from '../deploy/active/052f_deploy_query_inference_settlement';
import deployServiceSpendingStorage from '../deploy/active/052g_deploy_service_spending_storage';
import initializeContracts from '../deploy/active/998_initialize_contracts';
import activateQueryInference from '../deploy/active/998b_activate_query_inference';
import {
  MARKETPLACE_STORAGE_STATE,
  SERVICE_SPENDING_MAINNETS,
  STATE_RESET_VARIABLE,
  checkoutVersion,
  requireStateResetsBeforeHub,
  skipsServiceSpending,
} from '../utils/conviction-service-deploy';
import { Helpers } from '../utils/helpers';

const abiOf = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'abi', `${name}.json`), 'utf-8'));

const HUB = '0x1000000000000000000000000000000000000001';
const PUBLISHING_CONVICTION = '0x1000000000000000000000000000000000000003';
const SSS = '0x1000000000000000000000000000000000000004';
const SS = '0x1000000000000000000000000000000000000005';
const QIS = '0x1000000000000000000000000000000000000007';
const CHRONOS = '0x1000000000000000000000000000000000000008';
const DEPLOYER = '0x2000000000000000000000000000000000000001';
const HUB_OWNER = '0x2000000000000000000000000000000000000002';

/** Run `fn` with console.log captured. */
async function captured(fn: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
}

async function failureOf(fn: () => Promise<unknown>): Promise<Error | undefined> {
  try {
    await captured(fn);
  } catch (e) {
    return e as Error;
  }
  return undefined;
}

/**
 * A base spend a ServiceSpendingStorage recorded, as its BaseServiceSpendRecorded event: its block, and its amounts by
 * epoch. `undecoded` serves it as a log the ABI does not decode.
 */
type Spend = { block: number; firstEpoch: number; epochSpends: bigint[]; undecoded?: boolean };
/** What a run reads of the ServiceSpendingStorage at SPENDING (`buildsHre`'s `chain`). */
type Chain = { latest: number; spends?: Spend[]; cap?: bigint; span?: number };

/** Run `fn` with STATE_RESET_VARIABLE set to `value`, or unset where undefined, and restore it after. */
async function withStateReset<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const before = process.env[STATE_RESET_VARIABLE];
  if (value === undefined) delete process.env[STATE_RESET_VARIABLE];
  else process.env[STATE_RESET_VARIABLE] = value;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env[STATE_RESET_VARIABLE];
    else process.env[STATE_RESET_VARIABLE] = before;
  }
}

/** Unset STATE_RESET_VARIABLE for the tests of a block, whatever the shell that runs them sets, and restore it after. */
function withoutStateResetVariable() {
  let saved: string | undefined;
  before(() => {
    saved = process.env[STATE_RESET_VARIABLE];
    delete process.env[STATE_RESET_VARIABLE];
  });
  after(() => {
    if (saved !== undefined) process.env[STATE_RESET_VARIABLE] = saved;
  });
}

/** What the storages of `names` hold that a run starting them over discards, as a refusal lists it. */
const heldBy = (names: string[]) => names.map((name) => `${name}: ${MARKETPLACE_STORAGE_STATE[name]}`).join('; ');

function storageHre(opts: { network?: string; environment?: string }) {
  const deployed: string[] = [];
  const updates: string[] = [];
  const hre = {
    network: { name: opts.network ?? 'base_sepolia_v10', config: { environment: opts.environment ?? 'testnet' } },
    ethers: {
      getContractAt: async (name: string, address: string) => {
        throw new Error(`unexpected getContractAt(${name}, ${address})`);
      },
    },
    helpers: {
      deploy: async ({ newContractName }: { newContractName: string }) => {
        deployed.push(newContractName);
        return {};
      },
      updateContractParameters: async (name: string) => {
        updates.push(name);
      },
    },
  };
  return { hre, deployed, updates };
}

describe('@unit skipsServiceSpending — the mainnet networks that run service spending and the pool', () => {
  const on = (name: string, environment: string) => ({ network: { name, config: { environment } } }) as never;

  it('runs them on Base and Gnosis mainnet, on a testnet and on development, and skips them on every other mainnet network', () => {
    expect(SERVICE_SPENDING_MAINNETS).to.deep.equal(['base_mainnet', 'gnosis_mainnet']);
    for (const name of SERVICE_SPENDING_MAINNETS) expect(skipsServiceSpending(on(name, 'mainnet')), name).to.equal(false);
    for (const [name, environment] of [
      ['base_sepolia_v10', 'testnet'],
      ['hardhat', 'development'],
      ['localhost', 'development'],
    ]) {
      expect(skipsServiceSpending(on(name, environment)), name).to.equal(false);
    }
    for (const name of ['neuroweb_mainnet', 'another_mainnet']) expect(skipsServiceSpending(on(name, 'mainnet')), name).to.equal(true);
  });

  it('names the Hardhat networks of Base and Gnosis mainnet, each with its deployments file, and leaves NeuroWeb mainnet out', () => {
    const networks = hardhat.config.networks as Record<string, { environment?: string; chainId?: number }>;
    const chainIds: Record<string, number> = { base_mainnet: 8453, gnosis_mainnet: 100 };
    for (const name of SERVICE_SPENDING_MAINNETS) {
      expect(networks[name]?.environment, name).to.equal('mainnet');
      expect(networks[name]?.chainId, name).to.equal(chainIds[name]);
      expect(fs.existsSync(path.join(__dirname, '..', 'deployments', `${name}_contracts.json`)), name).to.equal(true);
    }
    expect(networks.neuroweb_mainnet?.environment).to.equal('mainnet');
    expect(networks.neuroweb_mainnet?.chainId).to.equal(2043);
    expect(skipsServiceSpending({ network: { name: 'neuroweb_mainnet', config: networks.neuroweb_mainnet } } as never)).to.equal(true);
  });
});

describe("@unit deploy/000 — the builds service spending needs, checked ahead of a run's deployments", () => {
  withoutStateResetVariable();
  const STAKING_V10 = '0x1000000000000000000000000000000000000009';
  const STAKING_KPI = '0x1000000000000000000000000000000000000011';
  const SPENDING = '0x1000000000000000000000000000000000000012';
  const PARAMETERS = '0x1000000000000000000000000000000000000013';
  // The block a recorded ServiceSpendingStorage was deployed in, and the latest block.
  const SPENDING_BLOCK = 71_799_706;
  const LATEST_BLOCK = 71_823_000;
  // The pages a run reads the spend history in with `chain` at its usual values, from the block the storage was
  // deployed in to the latest: 10,000 blocks, then twice as many, up to the latest.
  const PAGES = [
    [71_799_706, 71_809_705],
    [71_809_706, 71_823_000],
  ];
  const CHAIN: Chain = { latest: LATEST_BLOCK };
  /** A base spend the storage recorded at `block`: its BaseServiceSpendRecorded event. */
  const spend = (block: number, firstEpoch: number, ...epochSpends: bigint[]): Spend => ({
    block,
    firstEpoch,
    epochSpends,
  });
  const addressOf: Record<string, string> = {
    PublishingConviction: PUBLISHING_CONVICTION,
    ServiceSubscriptions: SS,
    StakingV10: STAKING_V10,
    StakingKPI: STAKING_KPI,
    ServiceSpendingStorage: SPENDING,
    ParametersStorage: PARAMETERS,
    QueryInferenceStorage: QIS,
    ServiceSubscriptionsStorage: SSS,
  };

  // Each check reads this checkout's versions from the build info, a file of
  // tens of megabytes that Hardhat parses again on every read, and tests below
  // run the check dozens of times. Read each contract's build info once, keep
  // one copy of each file, and let them go when these tests end.
  const buildInfoOf = new Map<string, Promise<BuildInfo | undefined>>();
  const buildInfoById = new Map<string, BuildInfo>();
  const checkoutArtifacts = {
    readArtifact: hardhat.artifacts.readArtifact.bind(hardhat.artifacts),
    getBuildInfo: (fqn: string): Promise<BuildInfo | undefined> => {
      let info = buildInfoOf.get(fqn);
      if (info === undefined) {
        info = hardhat.artifacts.getBuildInfo(fqn).then((read) => {
          if (read === undefined) return undefined;
          if (!buildInfoById.has(read.id)) buildInfoById.set(read.id, read);
          return buildInfoById.get(read.id);
        });
        buildInfoOf.set(fqn, info);
      }
      return info;
    },
  };
  after(() => {
    buildInfoOf.clear();
    buildInfoById.clear();
  });

  /**
   * A run on `network` that reuses the recorded contracts of `reused`, at those
   * versions, and deploys the rest from this checkout's builds, read from the
   * real build info: PublishingConviction 10.5.0, ServiceSubscriptions 1.6.0,
   * StakingV10 and StakingKPI 10.2.0, ServiceSpendingStorage 1.1.0 and
   * ParametersStorage 10.1.0.
   * The Hub names each reused contract at its recorded address, and nothing
   * else, unless `hubNames` says otherwise (undefined: it names no such
   * contract), and `hubFails` makes its reads fail. `records` adds entries to
   * the deployments file as they are, `deployed: false` among them, which the
   * run does not reuse. `chain` is what a run reads to tell whether the
   * `ServiceSpendingStorage` at `SPENDING` holds base spends: the Hub names
   * the `ParametersStorage` at `PARAMETERS`; the latest block is `latest`; the
   * storage recorded `spends`, each a BaseServiceSpendRecorded event at its
   * block, and its effective cap is `cap` (0 where not given); a log query
   * that spans more than `span` blocks is refused, as a provider refuses it.
   * `pages` lists the block ranges of the log queries served, `refused` those
   * refused. A test may change `chain` between two checks of one run.
   * `newContracts` are the contracts the run's Hub transaction registers, for
   * step 998's check.
   */
  const buildsHre = (
    reused: Record<string, string>,
    opts: {
      network?: string;
      environment?: string;
      hubNames?: Record<string, string | undefined>;
      hubFails?: Error;
      records?: Record<string, { evmAddress?: string; deployed: boolean; deploymentBlock?: number }>;
      // The version of each contract the Hub names (`hubNames`) that the run does not reuse.
      live?: Record<string, string>;
      chain?: Chain;
      newContracts?: { name: string; addr: string }[];
    } = {},
  ) => {
    const read: string[] = [];
    const hubReads: string[] = [];
    const pages: number[][] = [];
    const refused: number[][] = [];
    const { chain } = opts;
    const hubNames: Record<string, string | undefined> = {
      ...(chain ? { ParametersStorage: PARAMETERS } : {}),
      ...Object.fromEntries(Object.keys(reused).map((name) => [name, addressOf[name]])),
      ...opts.hubNames,
    };
    const hub = {
      'isContract(string)': async (name: string) => {
        hubReads.push(name);
        if (opts.hubFails) throw opts.hubFails;
        return hubNames[name] !== undefined;
      },
      getContractAddress: async (name: string) => {
        if (hubNames[name] === undefined) throw new Error(`execution reverted: ContractDoesNotExist("${name}")`);
        return hubNames[name];
      },
    };
    const contracts: Record<string, { evmAddress?: string; deployed: boolean }> = {
      Hub: { evmAddress: HUB, deployed: true },
      ...Object.fromEntries(Object.keys(reused).map((name) => [name, { evmAddress: addressOf[name], deployed: true }])),
      ...opts.records,
    };
    const hre = {
      artifacts: checkoutArtifacts,
      network: { name: opts.network ?? 'base_sepolia_v10', config: { environment: opts.environment ?? 'testnet' } },
      ethers: {
        getContractAt: async (name: string, address: string) => {
          if (name === 'Hub' && address === HUB) return hub;
          read.push(name);
          const contract: Record<string, unknown> = {};
          const live = opts.live?.[name];
          if (name in reused && address === addressOf[name]) contract.version = async () => reused[name];
          else if (live !== undefined && address === hubNames[name]) contract.version = async () => live;
          if (chain && name === 'ServiceSpendingStorage' && address === SPENDING) {
            const recorded = { event: 'BaseServiceSpendRecorded' };
            contract.filters = { BaseServiceSpendRecorded: () => recorded };
            contract.queryFilter = async (filter: unknown, from: number, to: number) => {
              if (filter !== recorded) throw new Error('unexpected log filter');
              if (chain.span !== undefined && to - from + 1 > chain.span) {
                refused.push([from, to]);
                throw new Error(`block range ${from}-${to} exceeds the limit of ${chain.span} blocks`);
              }
              pages.push([from, to]);
              return (chain.spends ?? [])
                .filter((s) => s.block >= from && s.block <= to)
                .map((s) =>
                  s.undecoded
                    ? { blockNumber: s.block }
                    : { blockNumber: s.block, args: { firstEpoch: BigInt(s.firstEpoch), epochSpends: s.epochSpends } },
                );
            };
            contract.effectiveBaseServiceCap = async () => chain.cap ?? 0n;
          }
          if (Object.keys(contract).length === 0) throw new Error(`unexpected getContractAt(${name}, ${address})`);
          return contract;
        },
        provider: {
          getBlockNumber: async () => {
            if (!chain) throw new Error('unexpected getBlockNumber');
            return chain.latest;
          },
        },
      },
      helpers: {
        isDeployed: (name: string) => contracts[name]?.deployed === true,
        contractDeployments: { contracts },
        newContracts: opts.newContracts ?? [],
        spendCheckpoints: new Map<string, number>(),
      },
    };
    return { hre, read, hubReads, pages, refused };
  };

  it("reads this checkout's builds from the build info: PublishingConviction 10.5.0, ServiceSubscriptions 1.6.0, StakingV10 and StakingKPI 10.2.0", async () => {
    expect(await checkoutVersion(hardhat, 'PublishingConviction')).to.equal('10.5.0');
    expect(await checkoutVersion(hardhat, 'ServiceSubscriptions')).to.equal('1.6.0');
    expect(await checkoutVersion(hardhat, 'StakingV10')).to.equal('10.2.0');
    expect(await checkoutVersion(hardhat, 'StakingKPI')).to.equal('10.2.0');
    expect(await checkoutVersion(hardhat, 'ServiceSpendingStorage')).to.equal('1.1.0');
    expect(await checkoutVersion(hardhat, 'ParametersStorage')).to.equal('10.1.0');
    expect(await checkoutVersion(hardhat, 'QueryInferenceStorage')).to.equal('1.1.0');
    expect(await checkoutVersion(hardhat, 'ServiceSubscriptionsStorage')).to.equal('1.3.0');
    expect(await checkoutVersion(hardhat, 'QueryInferenceSettlement')).to.equal('1.1.0');
  });

  it('refuses to leave the builds that read the marketplace settings from ParametersStorage beside one older than 10.1.0, and says to redeploy it', async () => {
    const { hre } = buildsHre({ ParametersStorage: '10.0.4' });
    const error = await failureOf(() => checkBuilds(hre as never));
    for (const reader of [
      'QueryInferenceStorage 1.1.0',
      'QueryInferenceSettlement 1.1.0',
      'ServiceSubscriptionsStorage 1.3.0',
      'ServiceSubscriptions 1.6.0',
      'ServiceSubscriptionsWallet 1.1.0',
      'ServiceSpendingStorage 1.1.0',
    ]) {
      expect(error?.message).to.contain(`${reader} (this checkout's build)`);
    }
    expect(error?.message).to.contain(`beside ParametersStorage 10.0.4 at ${PARAMETERS} on base_sepolia_v10`);
    expect(error?.message).to.contain('the batchState and maxBudgetsPerSubscription views nodes read would revert');
    expect(error?.message).to.match(
      /Set contracts\.ParametersStorage\.deployed to false in deployments\/base_sepolia_v10_contracts\.json, so this run redeploys it/,
    );

    // The same checkout with ParametersStorage built older: deploy from a newer checkout.
    const { hre: older } = buildsHre({});
    const built = await failureOf(() => checkBuilds({ ...older, artifacts: builtAs('ParametersStorage', '10.0.4') } as never));
    expect(built?.message).to.contain("beside ParametersStorage 10.0.4 on base_sepolia_v10");
    expect(built?.message).to.match(/Deploy from a checkout whose ParametersStorage is 10\.1\.0 or later\.$/);
  });

  it('lets those builds run beside a ParametersStorage of 10.1.0 or later, reused or deployed by the run', async () => {
    for (const reused of [{ ParametersStorage: '10.1.0' }, { ParametersStorage: '10.10.0' }, {}] as Record<string, string>[]) {
      const { hre } = buildsHre(reused);
      expect(await failureOf(() => checkBuilds(hre as never)), JSON.stringify(reused)).to.equal(undefined);
    }
  });

  it('refuses a reused ParametersStorage of 10.1.0 or later the Hub does not name, as a run that deployed it and stopped before its Hub transaction leaves it, before reading any other build', async () => {
    // The Hub still names the store it had, 10.0.4, or none: the readers the run registers would read that one.
    const OLD_PARAMETERS = '0x1000000000000000000000000000000000000014';
    for (const named of [OLD_PARAMETERS, undefined]) {
      for (const version of ['10.1.0', '10.10.0']) {
        const { hre, read } = buildsHre(
          { ParametersStorage: version },
          { network: 'base_mainnet', environment: 'mainnet', hubNames: { ParametersStorage: named }, live: { ParametersStorage: '10.0.4' } },
        );
        const error = await failureOf(() => checkBuilds(hre as never));
        expect(error?.message, `${version} ${named}`).to.contain(
          `deployments/base_mainnet_contracts.json records ParametersStorage as deployed at ${PARAMETERS}, but the Hub ${HUB} ` +
            `${named ? `names ${named}` : 'names no ParametersStorage'}: it is recorded and not registered.`,
        );
        expect(error?.message).to.contain(
          'Send the Hub transaction the run that deployed it printed, or set contracts.ParametersStorage.deployed to false, ' +
            'so this run redeploys it, and run the deploy again.',
        );
        expect(read, `${version} ${named}`).to.deep.equal(['ParametersStorage']);
      }
    }
  });

  it("refuses to keep a QueryInferenceStorage before 1.1.0 or a ServiceSubscriptionsStorage before 1.3.0 beside a ParametersStorage of 10.1.0 or later, reused or deployed by the run, before reading any other build, and says what replacing each takes: a migration, or, on a network that is not a mainnet one, a run that starts its state over where DKG_MARKETPLACE_STATE_RESET names the network", async () => {
    const file = 'deployments/base_sepolia_v10_contracts.json';
    for (const params of [{}, { ParametersStorage: '10.1.0' }] as Record<string, string>[]) {
      for (const kept of [
        { QueryInferenceStorage: '1.0.0' },
        { ServiceSubscriptionsStorage: '1.2.0' },
        { QueryInferenceStorage: '1.0.0', ServiceSubscriptionsStorage: '1.2.0' },
      ] as Record<string, string>[]) {
        // Alone, and beside builds of this release the run keeps, as on a network upgraded in place.
        for (const others of [{}, { PublishingConviction: '10.5.0', ServiceSpendingStorage: '1.1.0' }] as Record<
          string,
          string
        >[]) {
          const label = JSON.stringify({ ...params, ...kept, ...others });
          const { hre, read } = buildsHre({ ...params, ...kept, ...others });
          const error = await failureOf(() => checkBuilds(hre as never));
          const storages = Object.keys(kept);
          expect(error?.message, label).to.contain(
            `This run would keep ${storages.map((name) => `${name} ${kept[name]} at ${addressOf[name]}`).join(' and ')} ` +
              `beside ParametersStorage 10.1.0 (${params.ParametersStorage ? `the deployed ${PARAMETERS}` : "this checkout's build"}) ` +
              'on base_sepolia_v10.',
          );
          if (kept.QueryInferenceStorage) {
            expect(error?.message, label).to.contain(
              'Before 1.1.0, QueryInferenceStorage keeps its own copy of settings ParametersStorage holds: nodes would ' +
                'read its own batch bounds from its batchState view',
            );
            expect(error?.message, label).to.contain("its countReceipts would fix each epoch's λ at its own value");
          }
          if (kept.ServiceSubscriptionsStorage) {
            expect(error?.message, label).to.contain(
              'Before 1.3.0, ServiceSubscriptionsStorage keeps its own copy of settings ParametersStorage holds: nodes ' +
                'would read its own budgets per subscription from its maxBudgetsPerSubscription view',
            );
          }
          const many = storages.length > 1;
          const advice =
            `Replacing ${many ? 'them' : 'it'} takes a migration that keeps ${many ? 'their' : 'its'} state, which ` +
            'this deploy does not do. On a network that is not a mainnet one a run may start ' +
            `${many ? 'their' : 'its'} state over instead, with ` +
            storages.map((name) => `contracts.${name}.deployed`).join(' and ') +
            ` set to false in ${file} and DKG_MARKETPLACE_STATE_RESET=base_sepolia_v10: it registers ` +
            `${many ? 'new, empty ones' : 'a new, empty one'} in ${many ? 'their' : 'its'} place, which discards ` +
            `what ${many ? 'each holds' : 'it holds'} (${heldBy(storages)}).`;
          expect(error?.message?.endsWith(advice), `${label}: ${error?.message}`).to.equal(true);
          expect(error?.message, label).to.not.match(/redeploys it/);
          expect(read, label).to.deep.equal([...Object.keys(params), ...storages]);
          // That followed: each recorded with deployed false, so the run registers this release's in place of the one
          // the Hub names, which starts its state over: refused unless the variable names the network.
          const followed = () =>
            buildsHre(
              { ...params, ...kept, ...others },
              {
                records: Object.fromEntries(storages.map((name) => [name, { evmAddress: addressOf[name], deployed: false }])),
              },
            ).hre as never;
          const opening =
            `This run would register ${many ? 'new, empty storages' : 'a new, empty storage'} in place of ` +
            storages.map((name) => `the ${name} at ${addressOf[name]}`).join(' and ') +
            ` the Hub names on base_sepolia_v10, which starts ${many ? 'their' : 'its'} state over and discards what ` +
            `${many ? 'each holds' : 'it holds'} (${heldBy(storages)}). `;
          const unset = await failureOf(() => checkBuilds(followed()));
          expect(unset?.message, label).to.equal(
            opening +
              'A migration that keeps that state is the alternative, which this deploy does not do. On a network that ' +
              'is not a mainnet one a run may start it over only where DKG_MARKETPLACE_STATE_RESET names the network, ' +
              'and it is not set. To start it over, run the deploy again with ' +
              `DKG_MARKETPLACE_STATE_RESET=base_sepolia_v10; to keep ${many ? 'them' : 'it'}, record ` +
              `${many ? 'each' : 'it'} in ${file} at the address the Hub names, deployed true, and run the deploy again.`,
          );
          const another = await withStateReset('base_mainnet', () => failureOf(() => checkBuilds(followed())));
          expect(another?.message, label).to.contain('names the network, and it names base_mainnet. To start it over');
          expect(
            await withStateReset('base_sepolia_v10', () => failureOf(() => checkBuilds(followed()))),
            label,
          ).to.equal(undefined);
        }
      }
    }
    // At the versions that read the settings from ParametersStorage, the storages are kept.
    const current = buildsHre({ QueryInferenceStorage: '1.1.0', ServiceSubscriptionsStorage: '1.3.0' });
    expect(await failureOf(() => checkBuilds(current.hre as never))).to.equal(undefined);
    // On a mainnet network only a migration replaces them, and a run that would start them over is refused, whatever
    // the variable says.
    for (const network of SERVICE_SPENDING_MAINNETS) {
      const at = { network, environment: 'mainnet' };
      const kept = { QueryInferenceStorage: '1.0.0', ServiceSubscriptionsStorage: '1.2.0' };
      const error = await withStateReset(network, () => failureOf(() => checkBuilds(buildsHre(kept, at).hre as never)));
      expect(error?.message, network).to.match(
        /Replacing them takes a migration that keeps their state, which this deploy does not do, so this network cannot take ParametersStorage 10\.1\.0 until one does\.$/,
      );
      expect(error?.message, network).to.not.contain('DKG_MARKETPLACE_STATE_RESET');
      const records = {
        QueryInferenceStorage: { evmAddress: QIS, deployed: false },
        ServiceSubscriptionsStorage: { evmAddress: SSS, deployed: false },
      };
      const followed = await withStateReset(network, () =>
        failureOf(() => checkBuilds(buildsHre(kept, { ...at, records }).hre as never)),
      );
      expect(followed?.message, network).to.equal(
        `This run would register new, empty storages in place of the QueryInferenceStorage at ${QIS} and the ` +
          `ServiceSubscriptionsStorage at ${SSS} the Hub names on ${network}, which starts their state over and ` +
          `discards what each holds (${heldBy(['QueryInferenceStorage', 'ServiceSubscriptionsStorage'])}). On a ` +
          'mainnet network the deploy never does that: keeping that state takes a migration, which this deploy does ' +
          `not do. To keep them, record each in deployments/${network}_contracts.json at the address the Hub names, ` +
          'deployed true, and run the deploy again.',
      );
    }
  });

  it('refuses to keep a ServiceSpendingStorage before 1.1.0 beside a ParametersStorage of 10.1.0 or later, after every other check but the last, and says what replacing it takes: a migration, or, on a network that is not a mainnet one and only where it holds no base spends, a run that starts it over', async () => {
    const records = { ServiceSpendingStorage: { evmAddress: SPENDING, deployed: true, deploymentBlock: SPENDING_BLOCK } };
    for (const params of [{}, { ParametersStorage: '10.1.0' }] as Record<string, string>[]) {
      const label = JSON.stringify(params);
      const kept = { ...params, ServiceSpendingStorage: '1.0.0', PublishingConviction: '10.5.0' };
      const keeps =
        `This run would keep ServiceSpendingStorage 1.0.0 at ${SPENDING} beside ParametersStorage 10.1.0 ` +
        `(${params.ParametersStorage ? `the deployed ${PARAMETERS}` : "this checkout's build"}) on base_sepolia_v10. ` +
        'Before 1.1.0 it keeps its own base-service cap per window, which it enforces, so ' +
        "ParametersStorage's cap, the one the deploy sets, would not apply on this network. ";
      // It holds base spends, which a new one would lose: it needs a migration.
      const holding = buildsHre(kept, {
        records,
        chain: { ...CHAIN, spends: [spend(71_800_000, 661, 7n), spend(71_820_000, 700, 1n)] },
      });
      const error = await failureOf(() => checkBuilds(holding.hre as never));
      expect(error?.message, label).to.contain(
        keeps +
          'It holds base spends, in 2 epochs, from 661 to 700. A ServiceSpendingStorage is never replaced while it ' +
          'holds base spends',
      );
      expect(error?.message, label).to.match(
        /Moving them to a new one needs a migration that keeps them, which this deploy does not do, so this network cannot take ParametersStorage 10\.1\.0 until one does\.$/,
      );
      expect(error?.message, label).to.not.match(/deployed to false|redeploys it/);
      // It holds none, read from the block it was deployed in to the latest: a new one loses nothing.
      const empty = buildsHre(kept, { records, chain: CHAIN });
      expect((await failureOf(() => checkBuilds(empty.hre as never)))?.message, label).to.equal(
        keeps +
          'It holds no base spends (read from block 71799706 to 71823000). Replacing it takes a migration that keeps its ' +
          'state, which this deploy does not do. On a network that is not a mainnet one a run may start its state ' +
          'over instead, with contracts.ServiceSpendingStorage.deployed set to false in ' +
          'deployments/base_sepolia_v10_contracts.json and DKG_MARKETPLACE_STATE_RESET=base_sepolia_v10: it ' +
          `registers a new, empty one in its place, which discards what it holds (${heldBy(['ServiceSpendingStorage'])}).`,
      );
      expect(empty.pages, label).to.deep.equal(PAGES);
      // On a mainnet network only a migration replaces it.
      const mainnet = buildsHre(kept, { network: 'base_mainnet', environment: 'mainnet', records, chain: CHAIN });
      expect((await failureOf(() => checkBuilds(mainnet.hre as never)))?.message, label).to.match(
        /It holds no base spends \(read from block 71799706 to 71823000\)\. Replacing it takes a migration that keeps its state, which this deploy does not do, so this network cannot take ParametersStorage 10\.1\.0 until one does\.$/,
      );
      // At 1.1.0 it reads the cap from ParametersStorage, and the run goes through.
      const current = buildsHre({ ...params, ServiceSpendingStorage: '1.1.0', PublishingConviction: '10.5.0' });
      expect(await failureOf(() => checkBuilds(current.hre as never)), label).to.equal(undefined);
    }
    // Every other refusal comes first: here, a StakingV10 before 10.2.0 beside the storage the Hub names.
    const { hre } = buildsHre({ ServiceSpendingStorage: '1.0.0', StakingV10: '10.1.0' });
    const error = await failureOf(() => checkBuilds(hre as never));
    expect(error?.message).to.contain('StakingV10 and StakingKPI must be 10.2.0 or later there for good');
    expect(error?.message).to.not.contain('This run would keep ServiceSpendingStorage');
  });

  /**
   * testnet-canary's records: every marketplace contract but StakingV10 and
   * StakingKPI recorded to redeploy at the address the Hub names, at the
   * version there, StakingV10 and StakingKPI 10.2.0 kept. `chain` changes what
   * the run reads of the ServiceSpendingStorage, and the Hub transaction of
   * the run registers `newContracts`.
   */
  const QI_SETTLEMENT = '0x1000000000000000000000000000000000000015';
  const SS_WALLET = '0x1000000000000000000000000000000000000016';
  const canaryLive: Record<string, [string, string]> = {
    ParametersStorage: [PARAMETERS, '10.0.4'],
    QueryInferenceStorage: [QIS, '1.0.0'],
    QueryInferenceSettlement: [QI_SETTLEMENT, '1.0.0'],
    ServiceSubscriptionsStorage: [SSS, '1.2.0'],
    ServiceSubscriptions: [SS, '1.4.0'],
    ServiceSubscriptionsWallet: [SS_WALLET, '1.0.0'],
    ServiceSpendingStorage: [SPENDING, '1.0.0'],
    PublishingConviction: [PUBLISHING_CONVICTION, '10.4.0'],
  };
  const canaryHre = (
    chain: Chain,
    opts: { network?: string; environment?: string; newContracts?: { name: string; addr: string }[] } = {},
  ) =>
    buildsHre(
      { StakingV10: '10.2.0', StakingKPI: '10.2.0' },
      {
        ...opts,
        hubNames: Object.fromEntries(Object.entries(canaryLive).map(([name, [address]]) => [name, address])),
        live: Object.fromEntries(Object.entries(canaryLive).map(([name, [, version]]) => [name, version])),
        records: Object.fromEntries(
          Object.entries(canaryLive).map(([name, [evmAddress]]) => [
            name,
            { evmAddress, deployed: false, ...(name === 'ServiceSpendingStorage' ? { deploymentBlock: SPENDING_BLOCK } : {}) },
          ]),
        ),
        chain,
      },
    );
  const CANARY_STORAGES = ['QueryInferenceStorage', 'ServiceSubscriptionsStorage', 'ServiceSpendingStorage'];
  /** How a refusal to start the canary's storages over opens, at step 000 or at step 998's Hub transaction. */
  const canaryOpening = (network: string, hub = false) =>
    `${hub ? "This run's Hub transaction" : 'This run'} would register new, empty storages in place of the ` +
    `QueryInferenceStorage at ${QIS}, the ServiceSubscriptionsStorage at ${SSS} and the ServiceSpendingStorage at ` +
    `${SPENDING} the Hub names on ${network}, which starts their state over and discards what each holds ` +
    `(${heldBy(CANARY_STORAGES)}). `;

  it("lets testnet-canary's records through, every marketplace contract but StakingV10 and StakingKPI set to redeploy, only where DKG_MARKETPLACE_STATE_RESET names the network, the ServiceSpendingStorage the Hub names holds no base spends and its cap is 0", async () => {
    const opening = canaryOpening('base_sepolia_v10');
    // The variable unset: refused, with what each storage holds, the migration that would keep it, and how to start
    // them over or keep them. The cap is read first, then the storage's spend history, from the block it was
    // deployed in to the latest, in pages of 10,000 blocks.
    const unset = canaryHre({ ...CHAIN });
    expect((await failureOf(() => checkBuilds(unset.hre as never)))?.message).to.equal(
      opening +
        'A migration that keeps that state is the alternative, which this deploy does not do. On a network that is ' +
        'not a mainnet one a run may start it over only where DKG_MARKETPLACE_STATE_RESET names the network, and it ' +
        'is not set. To start it over, run the deploy again with DKG_MARKETPLACE_STATE_RESET=base_sepolia_v10; to ' +
        'keep them, record each in deployments/base_sepolia_v10_contracts.json at the address the Hub names, ' +
        'deployed true, and run the deploy again.',
    );
    expect(unset.pages).to.deep.equal(PAGES);
    expect(unset.read).to.deep.equal(['StakingV10', 'StakingKPI', 'ServiceSpendingStorage', 'ServiceSpendingStorage']);
    // Naming another network, or empty: refused the same way.
    for (const value of ['base_mainnet', '']) {
      const other = await withStateReset(value, () => failureOf(() => checkBuilds(canaryHre({ ...CHAIN }).hre as never)));
      expect(other?.message, value).to.contain(
        `names the network, and ${value ? `it names ${value}` : 'it is not set'}. To start it over`,
      );
    }
    // Naming this network, with no base spends and a cap of 0: through, and it says what it starts over.
    const allowed = canaryHre({ ...CHAIN });
    const lines = await withStateReset('base_sepolia_v10', () => captured(() => checkBuilds(allowed.hre as never)));
    expect(lines).to.deep.equal([
      `[DKG_MARKETPLACE_STATE_RESET] ${opening}DKG_MARKETPLACE_STATE_RESET names base_sepolia_v10, so the run goes ` +
        "on. Keep the ServiceSpendingStorage's cap at 0 until the Hub transaction is mined.",
    ]);
    expect(allowed.pages).to.deep.equal(PAGES);
    // A cap above 0: refused, whatever the variable says, until the Hub owner sets it to 0.
    for (const value of ['base_sepolia_v10', undefined]) {
      const capped = await withStateReset(value, () =>
        failureOf(() => checkBuilds(canaryHre({ ...CHAIN, cap: 5n * 10n ** 18n }).hre as never)),
      );
      expect(capped?.message, String(value)).to.equal(
        opening +
          "The ServiceSpendingStorage's effective cap per window (effectiveBaseServiceCap) is 5000000000000000000, " +
          'so an account could record a base spend in it before the Hub transaction is mined, which the new one ' +
          'would not hold. Have the Hub owner set the cap per window to 0 (on the storage itself before 1.1.0, in ' +
          'ParametersStorage from 1.1.0) and keep it there until the Hub transaction is mined. Then run the deploy ' +
          'again.',
      );
    }
    // Base spends, recorded in any block read, the first and the last included, in any epoch: refused whatever the
    // variable says, before the cap, and it never says to redeploy it.
    for (const [recorded, epoch] of [
      [spend(SPENDING_BLOCK, 660, 1n), 660],
      [spend(71_811_111, 689, 5n * 10n ** 18n), 689],
      // Dust of an account locked for 22 epochs: a spend of fewer wei than that lands in the last of its 23 epochs
      // alone, 712, past the current epoch plus one plus the lock of 12 today, 702.
      [spend(LATEST_BLOCK, 690, ...Array.from({ length: 22 }, () => 0n), 1n), 712],
    ] as const) {
      for (const value of ['base_sepolia_v10', undefined]) {
        const holding = await withStateReset(value, () =>
          failureOf(() => checkBuilds(canaryHre({ ...CHAIN, spends: [recorded], cap: 1n }).hre as never)),
        );
        expect(holding?.message, `${epoch} ${value}`).to.equal(
          opening +
            `The ServiceSpendingStorage holds base spends, in epoch ${epoch}. A ServiceSpendingStorage is never ` +
            'replaced while it holds base spends: a new one starts empty, so every epoch those spends came from ' +
            'would pay them twice, from the publishing pool and from the query/inference pool. Moving them to a new ' +
            'one needs a migration that keeps them, which this deploy does not do, whatever ' +
            'DKG_MARKETPLACE_STATE_RESET says. Set contracts.ServiceSpendingStorage.deployed back to true, so this ' +
            'run reuses it, and run the deploy again.',
        );
      }
    }
    // On a mainnet network the same records are refused whatever the variable says, and no storage is read.
    for (const network of SERVICE_SPENDING_MAINNETS) {
      const mainnet = canaryHre({ ...CHAIN }, { network, environment: 'mainnet' });
      const refused = await withStateReset(network, () => failureOf(() => checkBuilds(mainnet.hre as never)));
      expect(refused?.message, network).to.equal(
        canaryOpening(network) +
          'On a mainnet network the deploy never does that: keeping that state takes a migration, which this ' +
          `deploy does not do. To keep them, record each in deployments/${network}_contracts.json at the address ` +
          'the Hub names, deployed true, and run the deploy again.',
      );
      expect(mainnet.pages, network).to.deep.equal([]);
      expect(mainnet.read, network).to.deep.equal(['StakingV10', 'StakingKPI']);
    }
  });

  it("checks again at step 998, right before the Hub transaction, that the storages it would start over may be: the variable, and the write barrier since step 000 read the ServiceSpendingStorage", async () => {
    const NEW: Record<string, string> = {
      ParametersStorage: '0x4000000000000000000000000000000000000001',
      QueryInferenceStorage: '0x4000000000000000000000000000000000000002',
      ServiceSubscriptionsStorage: '0x4000000000000000000000000000000000000003',
      ServiceSpendingStorage: '0x4000000000000000000000000000000000000004',
      PublishingConviction: '0x4000000000000000000000000000000000000005',
    };
    const newContracts = Object.entries(NEW).map(([name, addr]) => ({ name, addr }));
    const opening = canaryOpening('base_sepolia_v10', true);
    const after =
      'So step 998 neither prints nor sends the Hub transaction: nothing this run deployed is registered, and ' +
      'deployments/base_sepolia_v10_contracts.json records all of it as deployed, which a later run would reuse and ' +
      'never register. There, set contracts.ParametersStorage.deployed, contracts.QueryInferenceStorage.deployed, ' +
      'contracts.ServiceSubscriptionsStorage.deployed, contracts.ServiceSpendingStorage.deployed and ' +
      'contracts.PublishingConviction.deployed to false, so the next run deploys each again, and record ' +
      `contracts.QueryInferenceStorage at ${QIS}, contracts.ServiceSubscriptionsStorage at ${SSS} and ` +
      `contracts.ServiceSpendingStorage at ${SPENDING}, the address the Hub names, where deployed true keeps each. ` +
      'Then run the deploy again.';
    /** Step 000 of a run, where it passes, then step 998's check after `between` changed the chain. */
    const run = async (between: (chain: Chain) => void) => {
      const chain: Chain = { ...CHAIN };
      const built = canaryHre(chain, { newContracts });
      return withStateReset('base_sepolia_v10', async () => {
        expect(await failureOf(() => checkBuilds(built.hre as never))).to.equal(undefined);
        built.pages.length = 0;
        between(chain);
        let lines: string[] = [];
        const error = await failureOf(async () => {
          lines = await captured(() => requireStateResetsBeforeHub(built.hre as never));
        });
        return { error, lines, pages: [...built.pages] };
      });
    };
    // Nothing changed: through, and it says what the transaction starts over. It reads the spend history on from the
    // block after the last one 000 read, where a spend recorded since would be, to the latest.
    const same = await run((chain) => {
      chain.latest = LATEST_BLOCK + 50;
    });
    expect(same.error).to.equal(undefined);
    expect(same.lines).to.deep.equal([
      `[DKG_MARKETPLACE_STATE_RESET] ${opening}DKG_MARKETPLACE_STATE_RESET names base_sepolia_v10, so the Hub ` +
        "transaction goes on. Keep the ServiceSpendingStorage's cap at 0 until the Hub transaction is mined.",
    ]);
    expect(same.pages).to.deep.equal([[LATEST_BLOCK + 1, LATEST_BLOCK + 50]]);
    // A block 000 read is not read again.
    const reread = await run((chain) => {
      chain.latest = LATEST_BLOCK + 50;
      chain.spends = [spend(LATEST_BLOCK, 688, 1n)];
    });
    expect(reread.error).to.equal(undefined);
    // A spend recorded since 000 read the history: refused, and it says how to go on.
    const spent = await run((chain) => {
      chain.latest = LATEST_BLOCK + 50;
      chain.spends = [spend(LATEST_BLOCK + 1, 689, 2n)];
    });
    // Dust recorded since, of an account locked for 30 epochs, in the last of them alone: refused all the same.
    const dust = await run((chain) => {
      chain.latest = LATEST_BLOCK + 50;
      chain.spends = [spend(LATEST_BLOCK + 7, 691, ...Array.from({ length: 30 }, () => 0n), 1n)];
    });
    expect(dust.error?.message).to.contain(
      'The ServiceSpendingStorage holds base spends, in epoch 721, recorded since step 000 of this run read it.',
    );
    expect(spent.error?.message).to.equal(
      opening +
        'The ServiceSpendingStorage holds base spends, in epoch 689, recorded since step 000 of this run read it. A ' +
        'ServiceSpendingStorage is never replaced while it holds base spends: a new one starts empty, so every epoch ' +
        'those spends came from would pay them twice, from the publishing pool and from the query/inference pool. ' +
        'Moving them to a new one needs a migration that keeps them, which this deploy does not do, whatever ' +
        `DKG_MARKETPLACE_STATE_RESET says. ${after}`,
    );
    // A cap raised since: refused.
    const capped = await run((chain) => (chain.cap = 1n));
    expect(capped.error?.message).to.equal(
      opening +
        "The ServiceSpendingStorage's effective cap per window (effectiveBaseServiceCap) is 1, so an account could " +
        'record a base spend in it before the Hub transaction is mined, which the new one would not hold. Have the ' +
        'Hub owner set the cap per window to 0 (on the storage itself before 1.1.0, in ParametersStorage from 1.1.0) ' +
        `and keep it there until the Hub transaction is mined. ${after}`,
    );
    // Step 000 of this run did not read it: refused, as the run cannot tell what was recorded since.
    const unread = canaryHre({ ...CHAIN }, { newContracts });
    const error = await withStateReset('base_sepolia_v10', () =>
      failureOf(() => requireStateResetsBeforeHub(unread.hre as never)),
    );
    expect(error?.message).to.equal(
      opening +
        'Step 000 of this run did not read the ServiceSpendingStorage for base spends, so this run cannot tell ' +
        `whether any were recorded since. ${after}`,
    );
    // The variable unset by then: refused.
    const unset = canaryHre({ ...CHAIN }, { newContracts });
    await withStateReset('base_sepolia_v10', () => failureOf(() => checkBuilds(unset.hre as never)));
    expect((await failureOf(() => requireStateResetsBeforeHub(unset.hre as never)))?.message).to.equal(
      opening +
        'A migration that keeps that state is the alternative, which this deploy does not do. On a network that is ' +
        'not a mainnet one a run may start it over only where DKG_MARKETPLACE_STATE_RESET names the network, and it ' +
        `is not set. ${after}`,
    );
    // On a mainnet network: refused, whatever the variable says, reading no storage.
    for (const network of SERVICE_SPENDING_MAINNETS) {
      const mainnet = canaryHre({ ...CHAIN }, { network, environment: 'mainnet', newContracts });
      const refused = await withStateReset(network, () =>
        failureOf(() => requireStateResetsBeforeHub(mainnet.hre as never)),
      );
      expect(refused?.message, network).to.contain(
        `${canaryOpening(network, true)}On a mainnet network the deploy never does that: keeping that state takes a ` +
          'migration, which this deploy does not do. So step 998 neither prints nor sends the Hub transaction',
      );
      expect(mainnet.read, network).to.deep.equal([]);
    }
  });

  it('reads the spend history in pages a provider serves: each page served doubles the next, a page refused is halved and read again, down to one block, and none spans more after, a spend in any page is found, and a log it cannot decode is refused', async () => {
    const records = { ServiceSpendingStorage: { evmAddress: SPENDING, deployed: true, deploymentBlock: SPENDING_BLOCK } };
    const kept = { ServiceSpendingStorage: '1.0.0', PublishingConviction: '10.5.0' };
    // A provider that serves at most 3,000 blocks a query: 10,000 and 5,000 are refused, then it reads 2,500 a page,
    // never more.
    const narrow = buildsHre(kept, {
      records,
      chain: { ...CHAIN, span: 3_000, spends: [spend(LATEST_BLOCK - 1, 700, 4n)] },
    });
    expect((await failureOf(() => checkBuilds(narrow.hre as never)))?.message).to.contain(
      'It holds base spends, in epoch 700. A ServiceSpendingStorage is never replaced while it holds base spends',
    );
    expect(narrow.refused).to.deep.equal([
      [SPENDING_BLOCK, SPENDING_BLOCK + 9_999],
      [SPENDING_BLOCK, SPENDING_BLOCK + 4_999],
    ]);
    expect(narrow.pages).to.have.length(10);
    expect(narrow.pages[0]).to.deep.equal([SPENDING_BLOCK, SPENDING_BLOCK + 2_499]);
    expect(narrow.pages[9]).to.deep.equal([71_822_206, LATEST_BLOCK]);
    for (let i = 1; i < narrow.pages.length; i++) expect(narrow.pages[i][0]).to.equal(narrow.pages[i - 1][1] + 1);
    // A provider that serves any span: each page twice the last, up to 1,000,000 blocks.
    const wide = buildsHre(kept, { records, chain: { latest: SPENDING_BLOCK + 2_000_000 } });
    await failureOf(() => checkBuilds(wide.hre as never));
    expect(wide.pages.map(([from, to]) => to - from + 1)).to.deep.equal([
      10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 640_000, 730_001,
    ]);
    // With no spend, every block read once, and it says which.
    const empty = buildsHre(kept, { records, chain: { ...CHAIN, span: 3_000 } });
    expect((await failureOf(() => checkBuilds(empty.hre as never)))?.message).to.contain(
      `It holds no base spends (read from block ${SPENDING_BLOCK} to ${LATEST_BLOCK}).`,
    );
    const blocks = empty.pages.reduce((sum, [from, to]) => sum + (to - from + 1), 0);
    expect(blocks).to.equal(LATEST_BLOCK - SPENDING_BLOCK + 1);
    // A provider that serves no query at all: refused, with its answer, after it refused a page of one block.
    const none = buildsHre(kept, { records, chain: { ...CHAIN, span: 0 } });
    expect((await failureOf(() => checkBuilds(none.hre as never)))?.message).to.equal(
      `This run cannot read the spend history of ServiceSpendingStorage ${SPENDING} on base_sepolia_v10 ` +
        `(BaseServiceSpendRecorded at block ${SPENDING_BLOCK}): block range ${SPENDING_BLOCK}-${SPENDING_BLOCK} ` +
        'exceeds the limit of 0 blocks. It reads that history to tell whether the storage holds base spends, which ' +
        'a new one would lose. Run the deploy again with a provider that serves these logs.',
    );
    expect(none.refused[none.refused.length - 1]).to.deep.equal([SPENDING_BLOCK, SPENDING_BLOCK]);
    expect(none.pages).to.deep.equal([]);
    // A log the ABI does not decode: refused, never skipped, as it may be a spend.
    const undecoded = buildsHre(kept, {
      records,
      chain: { ...CHAIN, spends: [{ ...spend(71_800_123, 700, 1n), undecoded: true }] },
    });
    expect((await failureOf(() => checkBuilds(undecoded.hre as never)))?.message).to.equal(
      `This run cannot decode the BaseServiceSpendRecorded log at block 71800123 of ServiceSpendingStorage ${SPENDING} ` +
        'on base_sepolia_v10. It reads every spend that storage recorded to tell whether it holds base spends, which a ' +
        'new one would lose.',
    );
  });

  it("reads the spend history from the Hub's deployment block where the storage's record has none, as only the PublishingConviction the Hub names records a spend, and from block 0 where neither has one", async () => {
    const kept = { ServiceSpendingStorage: '1.0.0', PublishingConviction: '10.5.0' };
    const HUB_BLOCK = 71_000_000;
    const fromHub = buildsHre(kept, {
      records: { Hub: { evmAddress: HUB, deployed: true, deploymentBlock: HUB_BLOCK } },
      chain: CHAIN,
    });
    expect((await failureOf(() => checkBuilds(fromHub.hre as never)))?.message).to.contain(
      `It holds no base spends (read from block ${HUB_BLOCK} to ${LATEST_BLOCK}).`,
    );
    expect(fromHub.pages[0]).to.deep.equal([HUB_BLOCK, HUB_BLOCK + 9_999]);
    const fromGenesis = buildsHre(kept, { chain: { latest: 25_000, spends: [spend(12_345, 3, 1n, 2n)] } });
    expect((await failureOf(() => checkBuilds(fromGenesis.hre as never)))?.message).to.contain(
      'It holds base spends, in 2 epochs, from 3 to 4.',
    );
    expect(fromGenesis.pages).to.deep.equal([
      [0, 9_999],
      [10_000, 25_000],
    ]);
  });

  it("step 998's check lets the fresh path through, reading only whether the Hub names each storage the transaction registers, and reads nothing on NeuroWeb mainnet or a development network", async () => {
    const newContracts = [
      { name: 'QueryInferenceStorage', addr: QIS },
      { name: 'ServiceSubscriptionsStorage', addr: SSS },
      { name: 'ServiceSpendingStorage', addr: SPENDING },
      { name: 'ServiceSubscriptions', addr: SS },
    ];
    for (const [network, environment] of [
      ['base_sepolia_v10', 'testnet'],
      ...SERVICE_SPENDING_MAINNETS.map((name) => [name, 'mainnet']),
    ]) {
      const fresh = buildsHre({}, { network, environment, newContracts });
      expect(await failureOf(() => requireStateResetsBeforeHub(fresh.hre as never)), network).to.equal(undefined);
      expect(fresh.hubReads, network).to.deep.equal([
        'QueryInferenceStorage',
        'ServiceSubscriptionsStorage',
        'ServiceSpendingStorage',
      ]);
      expect(fresh.read, network).to.deep.equal([]);
      // The Hub names the one the transaction registers: nothing is started over.
      const same = buildsHre(
        {},
        { network, environment, newContracts, hubNames: { QueryInferenceStorage: QIS, ServiceSpendingStorage: SPENDING } },
      );
      expect(await failureOf(() => requireStateResetsBeforeHub(same.hre as never)), network).to.equal(undefined);
    }
    for (const [network, environment] of [
      ['neuroweb_mainnet', 'mainnet'],
      ['hardhat', 'development'],
    ]) {
      const skipped = buildsHre({}, { network, environment, newContracts, hubNames: { QueryInferenceStorage: SS } });
      expect(await failureOf(() => requireStateResetsBeforeHub(skipped.hre as never)), network).to.equal(undefined);
      expect(skipped.hubReads, network).to.deep.equal([]);
    }
  });

  it('refuses a reused QueryInferenceStorage or ServiceSubscriptionsStorage the Hub does not name while it names another, as a run that deployed it and stopped before its Hub transaction leaves it, and never says to redeploy it', async () => {
    const OLD = '0x3000000000000000000000000000000000000009';
    for (const name of ['QueryInferenceStorage', 'ServiceSubscriptionsStorage']) {
      const version = name === 'QueryInferenceStorage' ? '1.1.0' : '1.3.0';
      for (const [network, environment] of [
        ['base_sepolia_v10', 'testnet'],
        ...SERVICE_SPENDING_MAINNETS.map((n) => [n, 'mainnet']),
      ]) {
        const label = `${name} ${network}`;
        const { hre } = buildsHre({ [name]: version }, { network, environment, hubNames: { [name]: OLD } });
        const error = await failureOf(() => checkBuilds(hre as never));
        expect(error?.message, label).to.contain(
          `deployments/${network}_contracts.json records ${name} as deployed at ${addressOf[name]}, but the Hub ` +
            `${HUB} names ${OLD}: it is recorded and not registered, so this run would neither register it nor keep ` +
            'the one the Hub names on record. ',
        );
        expect(error?.message?.endsWith(
          `To keep the one the Hub names, record it (contracts.${name}, at ${OLD}, deployed true), and run the ` +
            'deploy again.',
        ), label).to.equal(true);
        if (environment === 'mainnet') expect(error?.message, label).to.not.contain('Hub transaction');
        else {
          expect(error?.message, label).to.contain(
            'If the run that deployed it printed a Hub transaction that is not sent yet, sending it registers it in ' +
              "place of the one the Hub names, which starts that one's state over. ",
          );
        }
        expect(error?.message, label).to.not.match(/deployed to false|redeploys it/);
      }
      // Named at its recorded address: kept.
      expect(await failureOf(() => checkBuilds(buildsHre({ [name]: version }).hre as never)), name).to.equal(undefined);
    }
  });

  it('lets a run through that deploys ParametersStorage and every marketplace storage from this checkout, as on Base and Gnosis mainnet, with no DKG_MARKETPLACE_STATE_RESET, and reads none of them: the Hub names none', async () => {
    for (const [network, environment] of [
      ['base_sepolia_v10', 'testnet'],
      ...SERVICE_SPENDING_MAINNETS.map((name) => [name, 'mainnet']),
    ]) {
      const { hre, read, hubReads } = buildsHre(
        {},
        {
          network,
          environment,
          records: {
            ParametersStorage: { evmAddress: PARAMETERS, deployed: false },
            QueryInferenceStorage: { evmAddress: QIS, deployed: false },
            ServiceSubscriptionsStorage: { evmAddress: SSS, deployed: false },
          },
        },
      );
      expect(await failureOf(() => checkBuilds(hre as never)), network).to.equal(undefined);
      expect(read, network).to.deep.equal([]);
      expect(hubReads, network).to.include.members(['QueryInferenceStorage', 'ServiceSubscriptionsStorage']);
    }
  });

  /** This checkout's build info, with the `_VERSION` of `contract`'s source read as `version`. */
  const builtAs = (contract: string, version: string) => ({
    readArtifact: checkoutArtifacts.readArtifact,
    getBuildInfo: async (fqn: string) => {
      const info = await checkoutArtifacts.getBuildInfo(fqn);
      const [source, name] = fqn.split(':');
      if (name !== contract) return info;
      const content = info!.input.sources[source].content.replace(/(constant\s+_VERSION\s*=\s*")[^"]+"/, `$1${version}"`);
      return { ...info!, input: { ...info!.input, sources: { ...info!.input.sources, [source]: { content } } } };
    },
  });

  it("refuses a run when it cannot read the version of a build it would deploy, rather than letting it through", async () => {
    const artifact = await hardhat.artifacts.readArtifact('ServiceSubscriptions');
    for (const [buildInfo, why] of [
      [undefined, 'has no build info'],
      [{ input: { sources: { [artifact.sourceName]: { content: 'contract ServiceSubscriptions {}' } } } }, 'declares no _VERSION'],
    ] as const) {
      const { hre } = buildsHre({ PublishingConviction: '10.3.0' });
      const artifacts = {
        readArtifact: checkoutArtifacts.readArtifact,
        getBuildInfo: async (fqn: string) =>
          fqn.endsWith(':ServiceSubscriptions') ? buildInfo : checkoutArtifacts.getBuildInfo(fqn),
      };
      const error = await failureOf(() => checkBuilds({ ...hre, artifacts } as never));
      expect(error?.message).to.contain('Cannot read the version of the ServiceSubscriptions build this run would deploy');
      expect(error?.message).to.contain(why);
    }
    // ParametersStorage, read first, as the marketplace builds read their settings from it.
    const { hre } = buildsHre({ PublishingConviction: '10.3.0' });
    const artifacts = { readArtifact: hardhat.artifacts.readArtifact.bind(hardhat.artifacts), getBuildInfo: async () => undefined };
    const error = await failureOf(() => checkBuilds({ ...hre, artifacts } as never));
    expect(error?.message).to.contain('Cannot read the version of the ParametersStorage build this run would deploy');
  });

  it("lets this checkout's builds through when all are deployed from it, ServiceSpendingStorage among them, and asks the Hub only whether it names one, which PublishingConviction it names, and whether it names a QueryInferenceStorage or a ServiceSubscriptionsStorage the run would start over", async () => {
    for (const network of [undefined, ...SERVICE_SPENDING_MAINNETS]) {
      const { hre, read, hubReads } = buildsHre({}, network ? { network, environment: 'mainnet' } : {});
      expect(await failureOf(() => checkBuilds(hre as never)), network).to.equal(undefined);
      expect(read).to.have.length(0);
      expect(hubReads).to.deep.equal([
        'ServiceSpendingStorage',
        'PublishingConviction',
        'QueryInferenceStorage',
        'ServiceSubscriptionsStorage',
      ]);
    }
    // The PublishingConviction it names, which this run replaces, older than 10.4.0: read, and let through.
    for (const version of ['10.0.8', '10.2.0', '10.3.0']) {
      const { hre, read } = buildsHre({}, { hubNames: { PublishingConviction: PUBLISHING_CONVICTION }, live: { PublishingConviction: version } });
      expect(await failureOf(() => checkBuilds(hre as never)), version).to.equal(undefined);
      expect(read).to.deep.equal(['PublishingConviction']);
    }
  });

  it('lets a run through that leaves a StakingV10 and StakingKPI from 10.2.0 on, beside PublishingConviction 10.4.0 or later with ServiceSubscriptions 1.4.0 or later (10.5.0 with 1.5.0) and the storage the Hub names, or an older pair', async () => {
    for (const reused of [
      { StakingV10: '10.2.3' },
      { StakingKPI: '10.2.0' },
      { ServiceSubscriptions: '1.5.0' },
      { ServiceSubscriptions: '1.10.0', StakingV10: '10.2.0', StakingKPI: '10.3.0' },
      // A ServiceSpendingStorage the Hub names, beside builds that read it.
      { ServiceSpendingStorage: '1.1.0' },
      { ServiceSpendingStorage: '1.1.0', PublishingConviction: '10.5.0' },
      { ServiceSpendingStorage: '1.1.0', PublishingConviction: '11.0.0', StakingV10: '10.2.0' },
      {
        ServiceSpendingStorage: '1.1.0',
        PublishingConviction: '10.5.1',
        ServiceSubscriptions: '1.10.0',
        StakingV10: '10.3.0',
        StakingKPI: '10.2.1',
      },
      {
        ServiceSpendingStorage: '1.1.0',
        PublishingConviction: '10.4.0',
        ServiceSubscriptions: '1.4.0',
        StakingV10: '10.2.0',
        StakingKPI: '10.2.0',
      },
      // Older pairs, beside builds that read the storage, the Hub's or the first one 052g registers: 10.3.0 and 1.3.0
      // spend none of the base of an account scheduled in full on services, and 1.2.0 refuses such an account.
      { PublishingConviction: '10.3.0', ServiceSubscriptions: '1.3.0', StakingV10: '10.2.0', StakingKPI: '10.2.0' },
      { PublishingConviction: '10.2.0', ServiceSubscriptions: '1.2.0', StakingV10: '10.2.0' },
      { PublishingConviction: '10.0.8', ServiceSubscriptions: '1.2.0' },
      { ServiceSpendingStorage: '1.1.0', PublishingConviction: '10.2.0', ServiceSubscriptions: '1.2.0' },
    ] as Record<string, string>[]) {
      const { hre, read } = buildsHre(reused);
      expect(await failureOf(() => checkBuilds(hre as never)), JSON.stringify(reused)).to.equal(undefined);
      expect(read).to.have.members(Object.keys(reused));
    }
  });

  it('refuses a run that would leave ServiceSubscriptions 1.3.0 or later beside PublishingConviction 10.2.0 or 10.0.8, and names the redeploy flag', async () => {
    for (const version of ['10.2.0', '10.2.5', '10.0.8', '10.0.7']) {
      // ServiceSubscriptions 1.6.0 from this checkout, beside a reused PublishingConviction.
      const error = await failureOf(() => checkBuilds(buildsHre({ PublishingConviction: version }).hre as never));
      expect(error?.message, version).to.contain('ServiceSubscriptions 1.6.0 needs PublishingConviction 10.5.0 or later on base_sepolia_v10');
      expect(error?.message).to.contain(`ServiceSubscriptions 1.6.0 (this checkout's build) beside PublishingConviction ${version} (the deployed ${PUBLISHING_CONVICTION})`);
      expect(error?.message).to.match(/every funding of its services would revert/);
      expect(error?.message).to.contain('contracts.PublishingConviction.deployed to false in deployments/base_sepolia_v10_contracts.json');
      expect(error?.message).to.match(/same Hub transaction/);
      // Not the double-count refusal of 10.1.x, whose text stays as it is.
      expect(error?.message).to.not.match(/counted twice/);
    }
    // A reused ServiceSubscriptions 1.3.0 beside a reused 10.2.0: both registered, so the Hub holds the pair already,
    // and the redeploy registers PublishingConviction alone.
    const both = await failureOf(() => checkBuilds(buildsHre({ PublishingConviction: '10.2.0', ServiceSubscriptions: '1.3.0' }).hre as never));
    expect(both?.message).to.contain(
      `but the Hub already names ServiceSubscriptions 1.3.0 (the deployed ${SS}) beside PublishingConviction 10.2.0 (the deployed ${PUBLISHING_CONVICTION})`,
    );
    expect(both?.message).to.match(/every funding of its services reverts\./);
    expect(both?.message).to.contain('so this run redeploys it and its Hub transaction registers it');
    expect(both?.message).to.not.match(/same Hub transaction|would leave/);
  });

  it('refuses a run that would leave ServiceSubscriptions 1.4.0 or later beside PublishingConviction 10.3.x, whose budget view would revert, and names the redeploy flag', async () => {
    for (const version of ['10.3.0', '10.3.4']) {
      const error = await failureOf(() => checkBuilds(buildsHre({ PublishingConviction: version }).hre as never));
      expect(error?.message, version).to.contain('ServiceSubscriptions 1.6.0 needs PublishingConviction 10.5.0 or later on base_sepolia_v10');
      expect(error?.message).to.contain(`ServiceSubscriptions 1.6.0 (this checkout's build) beside PublishingConviction ${version} (the deployed ${PUBLISHING_CONVICTION})`);
      expect(error?.message).to.contain(
        'Its currentWindowAllowance would read serviceBaseRemaining, which that build lacks, so it would revert for every account.',
      );
      expect(error?.message).to.not.match(/every funding of its services/);
      expect(error?.message).to.contain('contracts.PublishingConviction.deployed to false in deployments/base_sepolia_v10_contracts.json');
      expect(error?.message).to.match(/same Hub transaction/);
    }
    const both = await failureOf(() =>
      checkBuilds(buildsHre({ PublishingConviction: '10.3.0', ServiceSubscriptions: '1.4.0' }).hre as never),
    );
    expect(both?.message).to.contain(
      `but the Hub already names ServiceSubscriptions 1.4.0 (the deployed ${SS}) beside PublishingConviction 10.3.0 (the deployed ${PUBLISHING_CONVICTION})`,
    );
    expect(both?.message).to.contain('its currentWindowAllowance reads serviceBaseRemaining, which that build lacks, so it reverts for every account.');
    expect(both?.message).to.contain('so this run redeploys it and its Hub transaction registers it');
  });

  it('refuses a run that would leave ServiceSubscriptions 1.5.0 or later beside PublishingConviction 10.4.x, which refuses every account funding while a treasury is set, and names the redeploy flag', async () => {
    for (const version of ['10.4.0', '10.4.2']) {
      const error = await failureOf(() => checkBuilds(buildsHre({ PublishingConviction: version }).hre as never));
      expect(error?.message, version).to.contain('ServiceSubscriptions 1.6.0 needs PublishingConviction 10.5.0 or later on base_sepolia_v10');
      expect(error?.message).to.contain(`ServiceSubscriptions 1.6.0 (this checkout's build) beside PublishingConviction ${version} (the deployed ${PUBLISHING_CONVICTION})`);
      expect(error?.message).to.contain(
        'While a treasury is set every account funding would revert.',
      );
      expect(error?.message).to.not.match(/serviceBaseRemaining|every funding of its services/);
      expect(error?.message).to.contain('contracts.PublishingConviction.deployed to false in deployments/base_sepolia_v10_contracts.json');
      expect(error?.message).to.match(/same Hub transaction/);
    }
    const both = await failureOf(() =>
      checkBuilds(buildsHre({ PublishingConviction: '10.4.0', ServiceSubscriptions: '1.5.0' }).hre as never),
    );
    expect(both?.message).to.contain(
      `but the Hub already names ServiceSubscriptions 1.5.0 (the deployed ${SS}) beside PublishingConviction 10.4.0 (the deployed ${PUBLISHING_CONVICTION})`,
    );
    expect(both?.message).to.contain('while a treasury is set every account funding reverts.');
    expect(both?.message).to.contain('so this run redeploys it and its Hub transaction registers it');
  });

  it("refuses a reused ServiceSubscriptions beside this checkout's PublishingConviction when that build is older than the one it needs", async () => {
    for (const [subscriptions, publishing, needed] of [
      ['1.3.0', '10.2.0', '10.3.0'],
      ['1.4.0', '10.3.0', '10.4.0'],
      ['1.5.0', '10.4.0', '10.5.0'],
    ]) {
      const { hre } = buildsHre({ ServiceSubscriptions: subscriptions });
      const error = await failureOf(() => checkBuilds({ ...hre, artifacts: builtAs('PublishingConviction', publishing) } as never));
      expect(error?.message, subscriptions).to.contain(
        `ServiceSubscriptions ${subscriptions} (the deployed ${SS}) beside PublishingConviction ${publishing} (this checkout's build)`,
      );
      expect(error?.message).to.contain(`Deploy from a checkout whose PublishingConviction is ${needed} or later.`);
    }
  });

  it('refuses a run that would leave PublishingConviction 10.1.x, which would count an account funding twice, and names the redeploy flag', async () => {
    for (const version of ['10.1.0', '10.1.3']) {
      const { hre } = buildsHre({ PublishingConviction: version });
      const error = await failureOf(() => checkBuilds(hre as never));
      expect(error?.message).to.match(/needs PublishingConviction 10\.2\.0 or later on base_sepolia_v10/);
      expect(error?.message).to.match(/counted twice/);
      expect(error?.message).to.match(/contracts\.PublishingConviction\.deployed to false/);
    }
  });

  it('refuses a run that would keep a StakingV10 below 10.1.0, which splits epochs without the pool, and names the redeploy flag', async () => {
    for (const version of ['10.0.4', '10.0.6']) {
      const { hre } = buildsHre({ StakingV10: version });
      const error = await failureOf(() => checkBuilds(hre as never));
      expect(error?.message).to.match(/needs StakingV10 10\.1\.0 or later on base_sepolia_v10/);
      expect(error?.message).to.contain(`${version} at ${STAKING_V10}`);
      expect(error?.message).to.match(/stays in the vault/);
      expect(error?.message).to.match(/contracts\.StakingV10\.deployed to false/);
    }
  });

  it('refuses a run that would leave PublishingConviction 10.4.0 or later beside a ServiceSubscriptions older than 1.4.0, or a StakingV10 or StakingKPI older than 10.2.0, and names each redeploy flag', async () => {
    for (const [reused, behind] of [
      [{ StakingV10: '10.1.0' }, { StakingV10: '10.2.0' }],
      [{ StakingKPI: '10.1.0' }, { StakingKPI: '10.2.0' }],
      [{ StakingV10: '10.1.3', StakingKPI: '10.0.2' }, { StakingV10: '10.2.0', StakingKPI: '10.2.0' }],
      // ServiceSubscriptions 1.3.0 needs no more than 10.3.0, and 1.4.0 no more than 10.4.0, but 10.5.0 needs 1.5.0.
      [{ ServiceSubscriptions: '1.3.0' }, { ServiceSubscriptions: '1.5.0' }],
      [{ ServiceSubscriptions: '1.4.0' }, { ServiceSubscriptions: '1.5.0' }],
      // A deployed 10.4.0, beside the storage the Hub names: a reader older than 10.2.0 there is the refusal below.
      [
        { ServiceSpendingStorage: '1.1.0', PublishingConviction: '10.4.0', ServiceSubscriptions: '1.3.0' },
        { ServiceSubscriptions: '1.4.0' },
      ],
    ] as [Record<string, string>, Record<string, string>][]) {
      const error = await failureOf(() => checkBuilds(buildsHre(reused).hre as never));
      const publishing = reused.PublishingConviction
        ? `PublishingConviction ${reused.PublishingConviction} (the deployed ${PUBLISHING_CONVICTION})`
        : "PublishingConviction 10.5.0 (this checkout's build)";
      expect(error?.message, JSON.stringify(reused)).to.contain(`${publishing} needs `);
      expect(error?.message).to.contain('on base_sepolia_v10, but this run would leave ');
      for (const [name, needs] of Object.entries(behind)) {
        expect(error?.message).to.contain(`${name} ${needs} or later`);
        expect(error?.message).to.contain(`${name} ${reused[name]} (the deployed ${addressOf[name]})`);
        expect(error?.message).to.contain(
          `Set contracts.${name}.deployed to false in deployments/base_sepolia_v10_contracts.json, so this run redeploys it.`,
        );
      }
      expect(error?.message).to.match(/would pay it twice/);
      // From 10.5.0, a ServiceSubscriptions before 1.5.0 would leave a set treasury's fee unpaid.
      if (behind.ServiceSubscriptions === '1.5.0') {
        expect(error?.message).to.contain('so one before 1.5.0 would book the whole cost and pay the treasury nothing.');
      } else {
        expect(error?.message).to.not.match(/pay the treasury nothing/);
      }
      expect(error?.message).to.match(/Then run the deploy again\.$/);
    }
  });

  it("refuses this checkout's PublishingConviction beside an older StakingKPI of the same checkout, and says to deploy from one whose builds are all new enough", async () => {
    const { hre } = buildsHre({});
    const error = await failureOf(() => checkBuilds({ ...hre, artifacts: builtAs('StakingKPI', '10.1.0') } as never));
    expect(error?.message).to.contain("PublishingConviction 10.5.0 (this checkout's build) needs StakingKPI 10.2.0 or later on base_sepolia_v10");
    expect(error?.message).to.contain("but this run would leave StakingKPI 10.1.0 (this checkout's build)");
    expect(error?.message).to.match(/Deploy from a checkout whose builds are all at those versions or later\.$/);
  });

  it('once the Hub names a ServiceSpendingStorage, refuses a run that would leave a StakingV10 or StakingKPI older than 10.2.0, whatever PublishingConviction it leaves', async () => {
    for (const [reused, old] of [
      [
        { ServiceSpendingStorage: '1.1.0', PublishingConviction: '10.3.0', ServiceSubscriptions: '1.3.0', StakingV10: '10.1.0' },
        ['StakingV10'],
      ],
      [
        { ServiceSpendingStorage: '1.1.0', PublishingConviction: '10.2.0', ServiceSubscriptions: '1.2.0', StakingKPI: '10.1.0' },
        ['StakingKPI'],
      ],
      [
        {
          ServiceSpendingStorage: '1.1.0',
          PublishingConviction: '10.2.0',
          ServiceSubscriptions: '1.2.0',
          StakingV10: '10.1.0',
          StakingKPI: '10.1.2',
        },
        ['StakingV10', 'StakingKPI'],
      ],
    ] as [Record<string, string>, string[]][]) {
      const error = await failureOf(() => checkBuilds(buildsHre(reused).hre as never));
      expect(error?.message, JSON.stringify(reused)).to.contain(
        `The Hub on base_sepolia_v10 names ServiceSpendingStorage ${SPENDING}, so StakingV10 and StakingKPI ` +
          'must be 10.2.0 or later there for good, but this run would leave ' +
          old.map((name) => `${name} ${reused[name]} (the deployed ${addressOf[name]})`).join(' and ') +
          `, which ${old.length > 1 ? 'do' : 'does'} not read it`,
      );
      expect(error?.message).to.match(/would pay the spends recorded there twice/);
      for (const name of old) {
        expect(error?.message).to.contain(
          `Set contracts.${name}.deployed to false in deployments/base_sepolia_v10_contracts.json, so this run redeploys it.`,
        );
      }
      expect(error?.message).to.match(/Then run the deploy again\.$/);
    }
  });

  it('while the Hub names no ServiceSpendingStorage, refuses a run that would leave a StakingV10 or StakingKPI older than 10.2.0, whatever PublishingConviction it leaves: 052g registers the first one beside them', async () => {
    for (const [reused, old] of [
      [{ PublishingConviction: '10.3.0', ServiceSubscriptions: '1.3.0', StakingV10: '10.1.0', StakingKPI: '10.1.0' }, ['StakingV10', 'StakingKPI']],
      [{ PublishingConviction: '10.2.0', ServiceSubscriptions: '1.2.0', StakingV10: '10.1.0' }, ['StakingV10']],
      [{ PublishingConviction: '10.0.8', ServiceSubscriptions: '1.2.0', StakingKPI: '10.1.2' }, ['StakingKPI']],
    ] as [Record<string, string>, string[]][]) {
      const error = await failureOf(() => checkBuilds(buildsHre(reused).hre as never));
      expect(error?.message, JSON.stringify(reused)).to.contain(
        'The Hub on base_sepolia_v10 names no ServiceSpendingStorage yet. 052g deploys the first one and ' +
          'registers it, in this run or a later one, and the Hub never names one beside a StakingV10 or StakingKPI ' +
          'older than 10.2.0',
      );
      expect(error?.message).to.contain(
        'but this run would leave ' +
          old.map((name) => `${name} ${reused[name]} (the deployed ${addressOf[name]})`).join(' and ') +
          '. ',
      );
      for (const name of old) {
        expect(error?.message).to.contain(
          `Set contracts.${name}.deployed to false in deployments/base_sepolia_v10_contracts.json, so this run redeploys it.`,
        );
      }
      expect(error?.message).to.match(/Then run the deploy again\.$/);
      expect(error?.message).to.not.match(/ needs /);
    }
    // An older StakingKPI of this checkout: deployed from a newer one.
    const { hre } = buildsHre({ PublishingConviction: '10.2.0', ServiceSubscriptions: '1.2.0' });
    const error = await failureOf(() => checkBuilds({ ...hre, artifacts: builtAs('StakingKPI', '10.1.0') } as never));
    expect(error?.message).to.contain('names no ServiceSpendingStorage yet');
    expect(error?.message).to.contain("but this run would leave StakingKPI 10.1.0 (this checkout's build).");
    expect(error?.message).to.match(/Deploy from a checkout whose builds are all at those versions or later\.$/);
  });

  it('refuses a run that would deploy another ServiceSpendingStorage beside the one the Hub names, and says how to record it', async () => {
    for (const reused of [
      {},
      { PublishingConviction: '10.4.0', ServiceSubscriptions: '1.4.0' },
      { PublishingConviction: '10.4.0', ServiceSubscriptions: '1.4.0', StakingV10: '10.2.0', StakingKPI: '10.2.0' },
      { PublishingConviction: '10.2.0', ServiceSubscriptions: '1.2.0' },
    ] as Record<string, string>[]) {
      const { hre } = buildsHre(reused, { hubNames: { ServiceSpendingStorage: SPENDING } });
      const error = await failureOf(() => checkBuilds(hre as never));
      expect(error?.message, JSON.stringify(reused)).to.contain(
        `The Hub on base_sepolia_v10 names ServiceSpendingStorage ${SPENDING}, and this run would deploy another and register it in its place.`,
      );
      expect(error?.message).to.contain('A ServiceSpendingStorage is never replaced while it holds base spends');
      expect(error?.message).to.match(/every epoch those spends came from would pay them twice/);
      expect(error?.message).to.contain(
        `Record it in deployments/base_sepolia_v10_contracts.json (contracts.ServiceSpendingStorage, at ${SPENDING}, deployed true)`,
      );
    }
  });

  it('refuses a recorded ServiceSpendingStorage the Hub does not name, or one recorded to redeploy while it holds base spends or the Hub names another, and never says to redeploy it', async () => {
    const OTHER = '0x1000000000000000000000000000000000000010';
    const file = 'deployments/base_sepolia_v10_contracts.json';
    for (const reused of [
      { ServiceSpendingStorage: '1.1.0' },
      { ServiceSpendingStorage: '1.1.0', PublishingConviction: '10.4.0', ServiceSubscriptions: '1.4.0' },
      { ServiceSpendingStorage: '1.1.0', PublishingConviction: '10.2.0', ServiceSubscriptions: '1.2.0' },
    ] as Record<string, string>[]) {
      // The Hub names none: a run's Hub transaction not sent yet, or the storage taken out of the Hub since.
      const unnamed = await failureOf(() =>
        checkBuilds(buildsHre(reused, { hubNames: { ServiceSpendingStorage: undefined } }).hre as never),
      );
      expect(unnamed?.message, JSON.stringify(reused)).to.contain(
        `${file} records ServiceSpendingStorage at ${SPENDING}, but the Hub ${HUB} names no ServiceSpendingStorage. ` +
          'A ServiceSpendingStorage is never replaced while it holds base spends',
      );
      expect(unnamed?.message).to.contain(
        'Send the Hub transaction the run that deployed it printed, if it printed one and it was never sent, or have ' +
          `the Hub owner register it (Hub.setContractAddress("ServiceSpendingStorage", ${SPENDING})), and run ` +
          'the deploy again.',
      );
      // The Hub names another.
      const other = await failureOf(() =>
        checkBuilds(buildsHre(reused, { hubNames: { ServiceSpendingStorage: OTHER } }).hre as never),
      );
      expect(other?.message, JSON.stringify(reused)).to.contain(
        `${file} records ServiceSpendingStorage at ${SPENDING}, but the Hub ${HUB} names ${OTHER}. `,
      );
      expect(other?.message).to.contain(
        `Record the one the Hub names (contracts.ServiceSpendingStorage, at ${OTHER}, deployed true) if it holds ` +
          'the spends, or have the Hub owner name the recorded one again if that one does, and run the deploy again.',
      );
      for (const message of [unnamed?.message, other?.message]) {
        expect(message).to.not.match(/deployed to false|redeploys it|recorded and not registered/);
      }
    }
    // Recorded with deployed false, so a run would deploy a new one in its place, whether the Hub names it or not:
    // refused while it holds base spends, which a new one would lose, whatever DKG_MARKETPLACE_STATE_RESET says.
    for (const named of [SPENDING, undefined]) {
      const { hre, pages } = buildsHre(
        {},
        {
          hubNames: { ServiceSpendingStorage: named },
          records: { ServiceSpendingStorage: { evmAddress: SPENDING, deployed: false, deploymentBlock: SPENDING_BLOCK } },
          chain: { ...CHAIN, spends: [spend(71_810_000, 690, 3n)] },
        },
      );
      const error = await withStateReset('base_sepolia_v10', () => failureOf(() => checkBuilds(hre as never)));
      if (named === undefined) {
        expect(error?.message).to.contain(
          `${file} records ServiceSpendingStorage at ${SPENDING} with deployed false, so this run would deploy a ` +
            'new one in its place, but it holds base spends, in epoch 690. A ServiceSpendingStorage is never ' +
            'replaced while it holds base spends',
        );
        expect(error?.message).to.contain(
          'Moving them to a new one needs a migration that keeps them, which this deploy does not do. The Hub ' +
            `${HUB} names no ServiceSpendingStorage: have the Hub owner register it again ` +
            `(Hub.setContractAddress("ServiceSpendingStorage", ${SPENDING})), set contracts.ServiceSpendingStorage.deployed back to true`,
        );
      } else {
        // The Hub names it: a run that starts it over, refused by the last check.
        expect(error?.message).to.contain(
          'This run would register a new, empty storage in place of the ServiceSpendingStorage at ' +
            `${SPENDING} the Hub names on base_sepolia_v10`,
        );
        expect(error?.message).to.contain(
          'The ServiceSpendingStorage holds base spends, in epoch 690. A ServiceSpendingStorage is never replaced ' +
            'while it holds base spends',
        );
        expect(error?.message).to.contain(
          'Moving them to a new one needs a migration that keeps them, which this deploy does not do, whatever ' +
            'DKG_MARKETPLACE_STATE_RESET says. ',
        );
      }
      expect(error?.message).to.match(
        /contracts\.ServiceSpendingStorage\.deployed back to true, so this run reuses it, and run the deploy again\.$/,
      );
      expect(error?.message).to.not.match(/deployed to false|redeploys it/);
      expect(pages, String(named)).to.deep.equal(PAGES);
    }
    // Recorded with deployed false while the Hub names another: refused as above, reading no spends of either.
    const another = buildsHre(
      {},
      {
        hubNames: { ServiceSpendingStorage: OTHER },
        records: { ServiceSpendingStorage: { evmAddress: SPENDING, deployed: false, deploymentBlock: SPENDING_BLOCK } },
        chain: CHAIN,
      },
    );
    expect((await failureOf(() => checkBuilds(another.hre as never)))?.message).to.contain(
      `${file} records ServiceSpendingStorage at ${SPENDING}, but the Hub ${HUB} names ${OTHER}. `,
    );
    expect(another.pages).to.deep.equal([]);
    // An entry at the zero address with deployed false records none: the run deploys the network's first.
    const zero = buildsHre({}, { records: { ServiceSpendingStorage: { evmAddress: ethers.ZeroAddress, deployed: false } } });
    expect(await failureOf(() => checkBuilds(zero.hre as never))).to.equal(undefined);
  });

  it('refuses a ServiceSpendingStorage recorded as deployed, by any value the deploy takes for true, with no address or the zero address: the run would deploy none and register none', async () => {
    const file = 'deployments/base_sepolia_v10_contracts.json';
    // Helpers.isDeployed reuses an entry whose deployed is truthy, a string "false" included.
    for (const deployed of [true, 'true', 'false', 1] as unknown as boolean[]) {
      for (const evmAddress of [ethers.ZeroAddress, undefined]) {
        for (const reused of [
          {},
          { PublishingConviction: '10.5.0' },
          { PublishingConviction: '10.2.0', ServiceSubscriptions: '1.2.0' },
        ] as Record<string, string>[]) {
          for (const named of [undefined, SPENDING]) {
            const { hre } = buildsHre(reused, {
              hubNames: { ServiceSpendingStorage: named },
              records: { ServiceSpendingStorage: { evmAddress, deployed } },
            });
            const error = await failureOf(() => checkBuilds(hre as never));
            const label = `${JSON.stringify(deployed)} ${evmAddress} ${JSON.stringify(reused)} ${named}`;
            expect(error?.message, label).to.contain(
              `${file} records ServiceSpendingStorage with deployed ${JSON.stringify(deployed)} and ` +
                `${evmAddress === undefined ? 'no address' : 'the zero address'}, so this run would deploy none and register none. `,
            );
            expect(error?.message, label).to.contain(
              named !== undefined
                ? `The Hub ${HUB} names ${SPENDING}: record it (contracts.ServiceSpendingStorage, at ${SPENDING}, ` +
                    'deployed true), so this run reuses it, and run the deploy again.'
                : `The Hub ${HUB} names none. If this network had one, have the Hub owner register it again and record it ` +
                    '(contracts.ServiceSpendingStorage, at its address, deployed true). Only if it never had one, ' +
                    'record that: contracts.ServiceSpendingStorage with evmAddress ' +
                    '0x0000000000000000000000000000000000000000 and deployed false, so 052g deploys the first one. Then run ' +
                    'the deploy again.',
            );
            expect(error?.message, label).to.not.match(/deployed to false|redeploys it|remove the entry/);
          }
          // The advice for a network that never had one, followed: the next run goes through.
          const followed = buildsHre(reused, {
            records: { ServiceSpendingStorage: { evmAddress: ethers.ZeroAddress, deployed: false } },
          });
          expect(await failureOf(() => checkBuilds(followed.hre as never)), JSON.stringify(reused)).to.equal(undefined);
        }
      }
    }
  });

  it('on a network whose deployments file records no deployed Hub yet, as a fresh testnet before step 001 deploys it, reads no Hub and lets the run through', async () => {
    for (const hub of [undefined, { evmAddress: HUB, deployed: false }, { deployed: true }]) {
      const { hre, read, hubReads } = buildsHre({}, { records: { Hub: hub } as never });
      expect(await failureOf(() => checkBuilds(hre as never)), JSON.stringify(hub)).to.equal(undefined);
      expect(hubReads, JSON.stringify(hub)).to.deep.equal([]);
      expect(read, JSON.stringify(hub)).to.deep.equal([]);
    }
    // A storage entry that records none, with deployed true, is still refused there: no Hub names one.
    const { hre, hubReads } = buildsHre(
      {},
      {
        records: {
          Hub: undefined,
          ServiceSpendingStorage: { evmAddress: ethers.ZeroAddress, deployed: true },
        } as never,
      },
    );
    const error = await failureOf(() => checkBuilds(hre as never));
    expect(error?.message).to.contain(
      'deployments/base_sepolia_v10_contracts.json records no deployed Hub, so none names one. If this network had one, ',
    );
    expect(hubReads).to.deep.equal([]);
  });

  it('refuses a run while the Hub names a PublishingConviction 10.4.0 or later beside no ServiceSpendingStorage, whether the run keeps it or redeploys it, and says to register its storage again, or to record that the network never had one', async () => {
    const file = 'deployments/base_sepolia_v10_contracts.json';
    const refused = (message: string | undefined, version: string, label: string) => {
      expect(message, label).to.contain(
        `The Hub ${HUB} on base_sepolia_v10 names PublishingConviction ${version} at ${PUBLISHING_CONVICTION}, ` +
          'which records the base spends of accounts scheduled in full in a ServiceSpendingStorage, but it names ' +
          `no ServiceSpendingStorage, and ${file} records none. ` +
          'A ServiceSpendingStorage is never replaced while it holds base spends',
      );
      expect(message, label).to.contain(
        'On a network that runs service spending, a deploy registers a PublishingConviction from 10.4.0 on only ' +
          'together with its storage, so unless it was registered by hand, this network had one: have the Hub owner ' +
          'register it again and record it ' +
          '(contracts.ServiceSpendingStorage, at its address, deployed true), and run the deploy again.',
      );
      expect(message, label).to.match(
        /Only if this network never had one, say so in deployments\/base_sepolia_v10_contracts\.json: record contracts\.ServiceSpendingStorage with evmAddress 0x0{40} and deployed false, and run the deploy again; 052g then deploys the first one\.$/,
      );
      expect(message, label).to.not.match(/\.deployed to false|redeploys it/);
    };
    const kept = [
      { PublishingConviction: '10.4.0', ServiceSubscriptions: '1.4.0' },
      { PublishingConviction: '10.5.0' },
      { PublishingConviction: '11.0.0', StakingV10: '10.2.0' },
      { PublishingConviction: '10.5.1', ServiceSubscriptions: '1.10.0', StakingV10: '10.3.0', StakingKPI: '10.2.1' },
    ] as Record<string, string>[];
    for (const reused of kept) {
      const error = await failureOf(() => checkBuilds(buildsHre(reused).hre as never));
      refused(error?.message, reused.PublishingConviction, JSON.stringify(reused));
    }
    // Redeployed: the run would register a new one beside a new, empty storage. The one the Hub names is read all
    // the same.
    const redeploying = (version: string, records: Record<string, { evmAddress?: string; deployed: boolean }> = {}) =>
      buildsHre(
        {},
        {
          hubNames: { PublishingConviction: PUBLISHING_CONVICTION },
          live: { PublishingConviction: version },
          records: { PublishingConviction: { evmAddress: PUBLISHING_CONVICTION, deployed: false }, ...records },
        },
      );
    for (const version of ['10.4.0', '11.0.0']) {
      const { hre, read, hubReads } = redeploying(version);
      refused((await failureOf(() => checkBuilds(hre as never)))?.message, version, `redeployed ${version}`);
      expect(read).to.deep.equal(['PublishingConviction']);
      expect(hubReads).to.deep.equal(['ServiceSpendingStorage', 'PublishingConviction']);
    }
    // The file's word that the network never had one, the zero address with deployed false, lets either run through:
    // 052g deploys the first one.
    const neverHadOne = { ServiceSpendingStorage: { evmAddress: ethers.ZeroAddress, deployed: false } };
    for (const reused of kept) {
      const error = await failureOf(() => checkBuilds(buildsHre(reused, { records: neverHadOne }).hre as never));
      expect(error, JSON.stringify(reused)).to.equal(undefined);
    }
    expect(await failureOf(() => checkBuilds(redeploying('10.4.0', neverHadOne).hre as never))).to.equal(undefined);
    // An entry with no address and deployed false is not that word.
    const noAddress = await failureOf(() =>
      checkBuilds(redeploying('10.4.0', { ServiceSpendingStorage: { deployed: false } }).hre as never),
    );
    refused(noAddress?.message, '10.4.0', 'no address, deployed false');
    // A PublishingConviction older than 10.4.0 records no spends, so the Hub may name it beside no storage, kept or
    // redeployed.
    for (const reused of [
      { PublishingConviction: '10.3.0', ServiceSubscriptions: '1.3.0' },
      { PublishingConviction: '10.2.0', ServiceSubscriptions: '1.2.0' },
    ] as Record<string, string>[]) {
      expect(await failureOf(() => checkBuilds(buildsHre(reused).hre as never)), JSON.stringify(reused)).to.equal(undefined);
    }
    for (const version of ['10.3.0', '10.2.0', '10.0.8']) {
      expect(await failureOf(() => checkBuilds(redeploying(version).hre as never)), version).to.equal(undefined);
    }
  });

  it('refuses a reused PublishingConviction, ServiceSubscriptions, StakingV10 or StakingKPI the Hub does not name at its recorded address, before judging its version', async () => {
    const OTHER = '0x1000000000000000000000000000000000000010';
    for (const [reused, name, address] of [
      [{ PublishingConviction: '10.3.0' }, 'PublishingConviction', PUBLISHING_CONVICTION],
      // Recorded and not registered comes first: a 10.1.x the Hub does not name is not judged a double count.
      [{ PublishingConviction: '10.1.0' }, 'PublishingConviction', PUBLISHING_CONVICTION],
      [{ PublishingConviction: '10.2.0', ServiceSubscriptions: '1.2.0' }, 'ServiceSubscriptions', SS],
      [{ StakingV10: '10.2.0' }, 'StakingV10', STAKING_V10],
      // Nor is a StakingV10 below 10.1.0 judged, or a StakingV10 or StakingKPI below 10.2.0.
      [{ StakingV10: '10.0.4' }, 'StakingV10', STAKING_V10],
      [{ ServiceSpendingStorage: '1.1.0', StakingV10: '10.1.0' }, 'StakingV10', STAKING_V10],
      // A StakingKPI recorded at 10.2.0 by a run whose Hub transaction was not sent, while the Hub names an older one.
      [{ ServiceSpendingStorage: '1.1.0', StakingV10: '10.2.0', StakingKPI: '10.2.0' }, 'StakingKPI', STAKING_KPI],
      [{ ServiceSpendingStorage: '1.1.0', StakingKPI: '10.1.0' }, 'StakingKPI', STAKING_KPI],
      [{ StakingKPI: '10.1.0' }, 'StakingKPI', STAKING_KPI],
    ] as const) {
      for (const named of [OTHER, undefined]) {
        const { hre } = buildsHre(reused, { hubNames: { [name]: named } });
        const error = await failureOf(() => checkBuilds(hre as never));
        expect(error?.message, `${JSON.stringify(reused)} ${named}`).to.contain(
          `deployments/base_sepolia_v10_contracts.json records ${name} as deployed at ${address}, but the Hub ${HUB} ` +
            `${named ? `names ${named}` : `names no ${name}`}: it is recorded and not registered.`,
        );
        expect(error?.message).to.contain(`contracts.${name}.deployed to false`);
        expect(error?.message).to.not.match(/counted twice| needs |must be 10\.2\.0|names no ServiceSpendingStorage yet/);
      }
    }
  });

  it('reads the Hub for a reused PublishingConviction, ServiceSubscriptions, StakingV10, StakingKPI or ServiceSpendingStorage, for whether it names a ServiceSpendingStorage, and, where it names none, for the PublishingConviction a run replaces, then for whether it names a QueryInferenceStorage or ServiceSubscriptionsStorage, and passes a failed read on as it is', async () => {
    const kept = buildsHre({ StakingV10: '10.2.0' });
    expect(await failureOf(() => checkBuilds(kept.hre as never))).to.equal(undefined);
    expect(kept.hubReads).to.deep.equal([
      'StakingV10',
      'ServiceSpendingStorage',
      'PublishingConviction',
      'QueryInferenceStorage',
      'ServiceSubscriptionsStorage',
    ]);
    const both = buildsHre({ PublishingConviction: '10.3.0', ServiceSubscriptions: '1.3.0' });
    expect(await failureOf(() => checkBuilds(both.hre as never))).to.equal(undefined);
    expect(both.hubReads).to.deep.equal([
      'PublishingConviction',
      'ServiceSubscriptions',
      'ServiceSpendingStorage',
      'QueryInferenceStorage',
      'ServiceSubscriptionsStorage',
    ]);
    const all = buildsHre({
      PublishingConviction: '10.4.0',
      ServiceSubscriptions: '1.4.0',
      StakingV10: '10.2.0',
      StakingKPI: '10.2.0',
      ServiceSpendingStorage: '1.1.0',
    });
    expect(await failureOf(() => checkBuilds(all.hre as never))).to.equal(undefined);
    expect(all.hubReads).to.deep.equal([
      'PublishingConviction',
      'ServiceSubscriptions',
      'StakingV10',
      'StakingKPI',
      'ServiceSpendingStorage',
      'QueryInferenceStorage',
      'ServiceSubscriptionsStorage',
    ]);
    const fault = new Error('header not found');
    for (const reused of [{ PublishingConviction: '10.3.0' }, { StakingV10: '10.2.0' }, { StakingKPI: '10.2.0' }, {}] as Record<string, string>[]) {
      const failing = buildsHre(reused, { hubFails: fault });
      expect(await failureOf(() => checkBuilds(failing.hre as never)), JSON.stringify(reused)).to.equal(fault);
    }
  });

  it('on Base and Gnosis mainnet, refuses what it refuses on a testnet, and names the network and its deployments file', async () => {
    for (const network of SERVICE_SPENDING_MAINNETS) {
      const at = { network, environment: 'mainnet' };
      const kept = buildsHre({ ServiceSpendingStorage: '1.1.0', PublishingConviction: '10.5.0', StakingV10: '10.2.0' }, at);
      expect(await failureOf(() => checkBuilds(kept.hre as never))).to.equal(undefined);
      expect(kept.read).to.have.members(['ServiceSpendingStorage', 'PublishingConviction', 'StakingV10']);

      const unnamed = await failureOf(() => checkBuilds(buildsHre({ PublishingConviction: '10.5.0' }, at).hre as never));
      expect(unnamed?.message).to.contain(`The Hub ${HUB} on ${network} names PublishingConviction 10.5.0 at ${PUBLISHING_CONVICTION}`);
      expect(unnamed?.message).to.contain(`deployments/${network}_contracts.json records none`);

      const first = await failureOf(() =>
        checkBuilds(buildsHre({ PublishingConviction: '10.2.0', ServiceSubscriptions: '1.2.0', StakingKPI: '10.1.0' }, at).hre as never),
      );
      expect(first?.message).to.contain(`The Hub on ${network} names no ServiceSpendingStorage yet`);
      expect(first?.message).to.contain(`contracts.StakingKPI.deployed to false in deployments/${network}_contracts.json`);

      const stale = await failureOf(() =>
        checkBuilds(buildsHre({ StakingKPI: '10.2.0' }, { ...at, hubNames: { StakingKPI: undefined } }).hre as never),
      );
      expect(stale?.message).to.contain(`deployments/${network}_contracts.json records StakingKPI as deployed at ${STAKING_KPI}`);

      const pair = await failureOf(() => checkBuilds(buildsHre({ PublishingConviction: '10.2.0' }, at).hre as never));
      expect(pair?.message).to.contain(`ServiceSubscriptions 1.6.0 needs PublishingConviction 10.5.0 or later on ${network}`);
      expect(pair?.message).to.contain(`contracts.PublishingConviction.deployed to false in deployments/${network}_contracts.json`);

      const publishing = await failureOf(() => checkBuilds(buildsHre({ PublishingConviction: '10.1.0' }, at).hre as never));
      expect(publishing?.message).to.contain(`needs PublishingConviction 10.2.0 or later on ${network}`);
      expect(publishing?.message).to.contain(`contracts.PublishingConviction.deployed to false in deployments/${network}_contracts.json`);

      const staking = await failureOf(() => checkBuilds(buildsHre({ StakingV10: '10.0.5' }, at).hre as never));
      expect(staking?.message).to.contain(`needs StakingV10 10.1.0 or later on ${network}`);
      expect(staking?.message).to.contain(`contracts.StakingV10.deployed to false in deployments/${network}_contracts.json`);

      const oldKpi = await failureOf(() => checkBuilds(buildsHre({ StakingKPI: '10.1.0' }, at).hre as never));
      expect(oldKpi?.message).to.contain(`needs StakingKPI 10.2.0 or later on ${network}`);
      expect(oldKpi?.message).to.contain(`contracts.StakingKPI.deployed to false in deployments/${network}_contracts.json`);

      const replaced = await failureOf(() =>
        checkBuilds(buildsHre({}, { ...at, hubNames: { ServiceSpendingStorage: SPENDING } }).hre as never),
      );
      expect(replaced?.message).to.contain(`The Hub on ${network} names ServiceSpendingStorage ${SPENDING}`);
      expect(replaced?.message).to.contain(`Record it in deployments/${network}_contracts.json`);
    }
  });

  it('lets the committed Base and Gnosis mainnet records through: each redeploys, or keeps a build the pool can run on', async () => {
    for (const network of SERVICE_SPENDING_MAINNETS) {
      const record = JSON.parse(
        fs.readFileSync(path.join(__dirname, '..', 'deployments', `${network}_contracts.json`), 'utf-8'),
      ).contracts as Record<string, { evmAddress: string; version: string; deployed: boolean }>;
      // The Hub names each recorded deployment, and no ServiceSpendingStorage: the run deploys one.
      const hub = {
        'isContract(string)': async (name: string) => record[name]?.deployed === true,
        getContractAddress: async (name: string) => record[name].evmAddress,
      };
      const hre = {
        artifacts: checkoutArtifacts,
        network: { name: network, config: { environment: 'mainnet' } },
        ethers: {
          getContractAt: async (name: string) => (name === 'Hub' ? hub : { version: async () => record[name].version }),
        },
        helpers: { isDeployed: (name: string) => record[name]?.deployed === true, contractDeployments: { contracts: record } },
      };
      expect(await failureOf(() => checkBuilds(hre as never)), network).to.equal(undefined);
    }
  });

  it('on any other mainnet network, NeuroWeb mainnet among them, refuses nothing and reads nothing', async () => {
    const { hre, read } = buildsHre(
      { PublishingConviction: '10.1.0', StakingV10: '10.0.5' },
      { network: 'neuroweb_mainnet', environment: 'mainnet' },
    );
    expect(await failureOf(() => checkBuilds(hre as never))).to.equal(undefined);
    expect(read).to.have.length(0);
  });

  it('on a development network, refuses nothing and reads nothing, whatever a leftover file records: that run reuses nothing', async () => {
    for (const network of ['hardhat', 'localhost']) {
      const { hre, read } = buildsHre({ PublishingConviction: '10.1.0', StakingV10: '10.0.5' }, { network, environment: 'development' });
      expect(await failureOf(() => checkBuilds(hre as never))).to.equal(undefined);
      expect(read).to.have.length(0);
    }
  });

  // The steps of deploy/active, in the order hardhat-deploy runs them: its
  // DeploymentsManager takes the tagged files in file order, each after its
  // dependencies, in the order they are listed.
  const scriptsDir = path.join(__dirname, '..', 'deploy', 'active');
  const steps = () =>
    fs
      .readdirSync(scriptsDir)
      .filter((file) => file.endsWith('.ts'))
      .sort()
      .map((file) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const loaded = require(path.join(scriptsDir, file)) as { default: DeployFunction };
        return { file, func: loaded.default, tags: (loaded.default.tags ?? []) as string[] };
      });
  const orderOf = (all: ReturnType<typeof steps>, tags: string[] = []) => {
    const order: typeof all = [];
    const atTheEnd: typeof all = [];
    const seen = new Set<string>();
    const visit = (step: (typeof all)[number]) => {
      if (seen.has(step.file)) return;
      for (const dependency of step.func.dependencies ?? []) {
        for (const other of all) if (other.tags.includes(dependency)) visit(other);
      }
      if (seen.has(step.file)) return;
      seen.add(step.file);
      (step.func.runAtTheEnd ? atTheEnd : order).push(step);
    };
    for (const step of all) if (tags.length === 0 || tags.some((tag) => step.tags.includes(tag))) visit(step);
    return [...order, ...atTheEnd];
  };

  it('runs first in a run of every step, and in every run by a tag that reaches the steps that need these builds', () => {
    const all = steps();
    const needing = (order: typeof all) => order.some((s) => /^(052[bdeg]|055)_/.test(s.file));
    const first = (order: typeof all) => order[0].file;
    const check = '000_check_service_spending_builds.ts';

    const everyStep = orderOf(all);
    expect(first(everyStep)).to.equal(check);
    expect(everyStep.some((s) => s.file.startsWith('052e_'))).to.equal(true);

    const tags = [...new Set(all.flatMap((s) => s.tags))];
    const reaching = tags.filter((tag) => needing(orderOf(all, [tag])));
    expect(reaching).to.include.members([
      'QueryInferenceStorage',
      'ServiceSubscriptions',
      'QueryInferenceSettlement',
      'StakingKPI',
      'PublishingConviction',
      'StakingV10',
      'ServiceSpendingStorage',
      'v10',
    ]);
    for (const tag of reaching) expect(first(orderOf(all, [tag])), `--tags ${tag}`).to.equal(check);
  });

  it("registers only in a run of every step, which reaches each build 000 reads as this checkout's: 998, which sends or prints the Hub transaction, has no tag, so a run by a tag registers nothing", () => {
    const all = steps();
    const hubTransaction = '998_initialize_contracts.ts';
    expect(all.find((s) => s.file === hubTransaction)?.tags).to.deep.equal([]);
    for (const tag of new Set(all.flatMap((s) => s.tags))) {
      expect(orderOf(all, [tag]).map((s) => s.file), `--tags ${tag}`).to.not.include(hubTransaction);
    }
    // --tags v10 leaves out StakingKPI's step, and the Hub transaction with it: the Hub keeps every contract it names.
    expect(orderOf(all, ['v10']).some((s) => s.file.startsWith('024_'))).to.equal(false);
    // A run of every step deploys each build recorded deployed: false, then registers them all at once.
    const everyStep = orderOf(all).map((s) => s.file);
    const hubAt = everyStep.indexOf(hubTransaction);
    for (const step of ['024_', '052b_', '052d_', '052g_', '055_']) {
      const at = everyStep.findIndex((file) => file.startsWith(step));
      expect(at >= 0 && at < hubAt, `${step} at ${at}, the Hub transaction at ${hubAt}`).to.equal(true);
    }
  });

  it('a development run goes past a leftover file, whose addresses hold no code on a new chain, and step 001 then clears its record', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-leftover-'));
    const LEFT = '0x3000000000000000000000000000000000000004';
    const NEW_HUB = '0x4000000000000000000000000000000000000001';
    fs.writeFileSync(
      path.join(dir, 'hardhat_contracts.json'),
      JSON.stringify({
        contracts: {
          Hub: { evmAddress: LEFT, version: '1.0.0', deployed: true },
          PublishingConviction: { evmAddress: LEFT, version: '10.2.0', deployed: true },
          StakingV10: { evmAddress: LEFT, version: '10.1.0', deployed: true },
        },
      }),
    );
    const sent: string[] = [];
    const hre = {
      network: { name: 'hardhat', config: { environment: 'development' } },
      config: { paths: { deployments: dir } },
      getNamedAccounts: async () => ({ deployer: DEPLOYER }),
      deployments: {
        deploy: async (name: string) => {
          sent.push(name);
          return { address: NEW_HUB, receipt: { blockNumber: 1 } };
        },
      },
      ethers: {
        // As a chain with no code at an address answers a call there.
        getContractAt: async (_: unknown, address: string) => ({
          version: async () => {
            if (address === LEFT) throw new Error('could not decode result data (value="0x")');
            return '1.0.0';
          },
        }),
      },
      helpers: undefined as unknown as Helpers,
    };
    hre.helpers = new Helpers(hre as never);
    try {
      // The check comes first, so it is what sees the file, not what 001 leaves.
      const order = orderOf(steps()).filter((s) => /^00[01]_/.test(s.file));
      expect(order.map((s) => s.file.split('_')[0])).to.deep.equal(['000', '001']);
      expect(hre.helpers.isDeployed('StakingV10')).to.equal(true);
      const error = await failureOf(async () => {
        for (const step of order) await step.func(hre as never);
      });
      expect(error).to.equal(undefined);
      expect(sent).to.deep.equal(['Hub']);
      expect(Object.keys(hre.helpers.contractDeployments.contracts)).to.deep.equal(['Hub']);
      expect(hre.helpers.contractDeployments.contracts.Hub.evmAddress).to.equal(NEW_HUB);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Each recorded build is flagged as the operator left it. Whatever else the run
  // redeploys, Ask comes before 052e and 052e's storages before 052d, so a
  // refusal in either step would have left a contract recorded and unregistered.
  const OLD_ASK = '0x3000000000000000000000000000000000000001';
  const OLD_PUBLISHING = '0x3000000000000000000000000000000000000002';
  const OLD_STAKING = '0x3000000000000000000000000000000000000003';
  for (const { over, refused, flag, publishing, staking } of [
    {
      over: 'StakingV10 10.0.4',
      refused: /needs StakingV10 10\.1\.0 or later/,
      flag: 'StakingV10',
      publishing: { version: '10.0.8', deployed: false },
      staking: { version: '10.0.4', deployed: true },
    },
    {
      over: 'PublishingConviction 10.1.3',
      refused: /needs PublishingConviction 10\.2\.0 or later/,
      flag: 'PublishingConviction',
      publishing: { version: '10.1.3', deployed: true },
      staking: { version: '10.0.4', deployed: false },
    },
    {
      // This checkout's ServiceSubscriptions 1.6.0 beside a kept 10.2.0, or a kept 10.3.0.
      over: 'PublishingConviction 10.2.0 beside ServiceSubscriptions 1.6.0',
      refused: /ServiceSubscriptions 1\.6\.0 needs PublishingConviction 10\.5\.0 or later/,
      flag: 'PublishingConviction',
      publishing: { version: '10.2.0', deployed: true },
      staking: { version: '10.0.4', deployed: false },
    },
    {
      over: 'PublishingConviction 10.3.0 beside ServiceSubscriptions 1.6.0',
      refused: /ServiceSubscriptions 1\.6\.0 needs PublishingConviction 10\.5\.0 or later/,
      flag: 'PublishingConviction',
      publishing: { version: '10.3.0', deployed: true },
      staking: { version: '10.0.4', deployed: false },
    },
    {
      // This checkout's PublishingConviction 10.5.0 beside a kept StakingV10 10.1.0, which reads no service spends.
      over: 'StakingV10 10.1.0 beside PublishingConviction 10.5.0',
      refused: /needs StakingV10 10\.2\.0 or later/,
      flag: 'StakingV10',
      publishing: { version: '10.0.8', deployed: false },
      staking: { version: '10.1.0', deployed: true },
    },
  ]) {
    it(`a run refused over ${over} deploys and records nothing, so the corrected retry registers every contract in the Hub transaction`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-retry-'));
      const file = path.join(dir, 'base_sepolia_v10_contracts.json');
      fs.writeFileSync(
        file,
        JSON.stringify({
          contracts: {
            Hub: { evmAddress: HUB, version: '1.0.0', deployed: true },
            Ask: { evmAddress: OLD_ASK, version: '10.0.0', deployed: false },
            PublishingConviction: { evmAddress: OLD_PUBLISHING, ...publishing },
            StakingV10: { evmAddress: OLD_STAKING, ...staking },
          },
        }),
      );

      // One process of `hardhat deploy`, over the real Helpers and the real steps
      // that deploy these contracts, in the order of a run of every step.
      const run = async () => {
        const sent: string[] = [];
        const versionAt: Record<string, string> = { [OLD_PUBLISHING]: publishing.version, [OLD_STAKING]: staking.version };
        const registered: Record<string, string> = { PublishingConviction: OLD_PUBLISHING, StakingV10: OLD_STAKING };
        const hre = {
          artifacts: hardhat.artifacts,
          network: { name: 'base_sepolia_v10', config: { environment: 'testnet' } },
          config: { paths: { deployments: dir } },
          getNamedAccounts: async () => ({ deployer: DEPLOYER }),
          deployments: {
            deploy: async (name: string) => {
              sent.push(name);
              return { address: ethers.zeroPadValue(ethers.toBeHex(0x4000n + BigInt(sent.length)), 20), receipt: { blockNumber: 1 } };
            },
          },
          ethers: {
            provider: { getTransactionCount: async () => 0 },
            // The Hub names the recorded PublishingConviction and StakingV10, the ones registered before this run.
            getContractAt: async (name: unknown, address: string) =>
              name === 'Hub'
                ? {
                    'isContract(string)': async (n: string) => n in registered,
                    getContractAddress: async (n: string) => registered[n],
                  }
                : { version: async () => versionAt[address] ?? '10.2.0' },
          },
          helpers: undefined as unknown as Helpers,
        };
        hre.helpers = new Helpers(hre as never);
        hre.helpers.updateContractParameters = async () => undefined;
        const wanted = /^(000|020|052b|052c|052d|052e|052f|052g|055)_/;
        const order = orderOf(steps()).filter((s) => wanted.test(s.file));
        expect(order.map((s) => s.file.split('_')[0])).to.deep.equal(['000', '020', '052e', '052c', '052f', '052g', '052b', '052d', '055']);
        const error = await failureOf(async () => {
          for (const step of order) await step.func(hre as never);
        });
        return { error, sent, helpers: hre.helpers };
      };

      try {
        const before = fs.readFileSync(file, 'utf-8');
        const first = await run();
        expect(first.error?.message).to.match(refused);
        expect(first.sent).to.have.length(0);
        expect(first.helpers.newContracts).to.have.length(0);
        expect(fs.readFileSync(file, 'utf-8')).to.equal(before);

        // The operator corrects the flag and runs the deploy again.
        const corrected = JSON.parse(before);
        corrected.contracts[flag].deployed = false;
        fs.writeFileSync(file, JSON.stringify(corrected));
        const retried = await run();
        expect(retried.error).to.equal(undefined);
        expect(retried.helpers.newContracts.map((c) => c.name)).to.deep.equal(retried.sent);
        expect(retried.sent).to.have.members([
          'Ask',
          'QueryInferenceStorage',
          'ServiceSubscriptionsStorage',
          'QueryInferenceSettlement',
          'PublishingConviction',
          'ServiceSubscriptions',
          'ServiceSubscriptionsWallet',
          'ServiceSpendingStorage',
          'StakingV10',
        ]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe('@unit deploy/052c — ServiceSubscriptionsStorage', () => {
  it('on NeuroWeb mainnet, as on any mainnet network but Base and Gnosis, deploys nothing and sets no parameters', async () => {
    const { hre, deployed, updates } = storageHre({ network: 'neuroweb_mainnet', environment: 'mainnet' });
    const lines = await captured(() => deployStorage(hre as never));
    expect(deployed).to.have.length(0);
    expect(updates).to.have.length(0);
    expect(lines.join('\n')).to.contain(
      'neuroweb_mainnet: Conviction Account service spending is not deployed on this mainnet network ' +
        '(only on base_mainnet and gnosis_mainnet), so this step is skipped.',
    );
  });

  it('elsewhere, Base and Gnosis mainnet included, deploys, with no parameters to set (ParametersStorage holds them) and no reads of any other contract', async () => {
    for (const where of [
      { network: 'base_sepolia_v10', environment: 'testnet' },
      { network: 'hardhat', environment: 'development' },
      { network: 'base_mainnet', environment: 'mainnet' },
      { network: 'gnosis_mainnet', environment: 'mainnet' },
    ]) {
      const { hre, deployed, updates } = storageHre(where);
      const lines = await captured(() => deployStorage(hre as never));
      expect(deployed).to.deep.equal(['ServiceSubscriptionsStorage']);
      expect(updates).to.have.length(0);
      expect(lines).to.have.length(0);
    }
  });

  it('runs after the check of the builds and ParametersStorage, and the parameters hold no schedule cut-over any more', () => {
    expect(deployStorage.dependencies).to.deep.equal(['ServiceSpendingBuilds', 'Hub', 'ParametersStorage']);
    const parameters = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'deployments', 'parameters.json'), 'utf-8'),
    ) as Record<string, unknown>;
    expect(JSON.stringify(parameters)).to.not.match(/exactScheduleFrom/);
    expect(new Interface(abiOf('ServiceSubscriptionsStorage')).getFunction('exactScheduleFrom')).to.equal(null);
  });
});

describe('@unit deploy/052d — ServiceSubscriptions and the PublishingConviction it needs', () => {
  const ssHre = (version: string, opts: { network?: string; environment?: string } = {}) => {
    const deployed: string[] = [];
    const network = opts.network ?? 'base_sepolia_v10';
    const hre = {
      network: { name: network, config: { environment: opts.environment ?? 'testnet' } },
      ethers: { getContractAt: async () => ({ version: async () => version }) },
      helpers: {
        deploy: async ({ newContractName }: { newContractName: string }) => {
          deployed.push(newContractName);
        },
        contractDeployments: { contracts: { PublishingConviction: { evmAddress: PUBLISHING_CONVICTION } } },
      },
    };
    return { hre, deployed };
  };

  it('deploys ServiceSubscriptions, then ServiceSubscriptionsWallet, against 10.2.0 or later, on a testnet and on Base and Gnosis mainnet', async () => {
    for (const version of ['10.2.0', '10.2.3', '10.10.0', '11.0.0']) {
      for (const where of [
        { network: 'base_sepolia_v10', environment: 'testnet' },
        { network: 'base_mainnet', environment: 'mainnet' },
        { network: 'gnosis_mainnet', environment: 'mainnet' },
      ]) {
        const { hre, deployed } = ssHre(version, where);
        const lines = await captured(() => deployServiceSubscriptions(hre as never));
        expect(deployed).to.deep.equal(['ServiceSubscriptions', 'ServiceSubscriptionsWallet']);
        expect(lines).to.have.length(0);
      }
    }
  });

  it('on NeuroWeb mainnet, deploys nothing, whatever build the run leaves', async () => {
    for (const version of ['10.0.7', '10.1.0', '10.2.0']) {
      const { hre, deployed } = ssHre(version, { network: 'neuroweb_mainnet', environment: 'mainnet' });
      const lines = await captured(() => deployServiceSubscriptions(hre as never));
      expect(deployed).to.have.length(0);
      expect(lines.join('\n')).to.contain(
        'neuroweb_mainnet: Conviction Account service spending is not deployed on this mainnet network ' +
          '(only on base_mainnet and gnosis_mainnet), so this step, and ServiceSubscriptionsWallet with it, is skipped.',
      );
    }
  });

  it('against a build with no coverServiceCost, deploys with a note, so other deploys go on', async () => {
    for (const version of ['10.0.7', '10.0.8', '1.0.0']) {
      for (const network of ['gnosis_chiado_test', 'base_sepolia_v10']) {
        const { hre, deployed } = ssHre(version, { network, environment: 'testnet' });
        const lines = await captured(() => deployServiceSubscriptions(hre as never));
        expect(deployed).to.deep.equal(['ServiceSubscriptions', 'ServiceSubscriptionsWallet']);
        const note = lines.find((line) => line.includes(`${network} keeps PublishingConviction ${version},`));
        expect(note, lines.join('\n')).to.contain('stay off');
        expect(note).to.contain('until PublishingConviction 10.5.0 is registered');
      }
    }
  });
});

describe('@unit deploy/052e — QueryInferenceStorage, and the StakingV10 and StakingKPI that will read it', () => {
  const STAKING_V10 = '0x1000000000000000000000000000000000000009';
  const STAKING_KPI = '0x100000000000000000000000000000000000000a';

  /** A run on `network` that reuses the recorded contracts of `reused`, at those versions, and deploys the rest. */
  const qisHre = (opts: { network?: string; environment?: string; reused?: Record<string, string> } = {}) => {
    const deployed: string[] = [];
    const updates: string[] = [];
    const reused = opts.reused ?? {};
    const addressOf: Record<string, string> = { StakingV10: STAKING_V10, StakingKPI: STAKING_KPI };
    const hre = {
      network: { name: opts.network ?? 'hardhat', config: { environment: opts.environment ?? 'development' } },
      ethers: {
        getContractAt: async (name: string, address: string) => {
          if (name in reused && address === addressOf[name]) return { version: async () => reused[name] };
          throw new Error(`unexpected getContractAt(${name}, ${address})`);
        },
      },
      helpers: {
        isDeployed: (name: string) => name in reused,
        deploy: async ({ newContractName }: { newContractName: string }) => {
          deployed.push(newContractName);
          return {};
        },
        updateContractParameters: async (name: string) => {
          updates.push(name);
        },
        contractDeployments: {
          contracts: Object.fromEntries(Object.keys(reused).map((name) => [name, { evmAddress: addressOf[name], deployed: true }])),
        },
      },
    };
    return { hre, deployed, updates };
  };

  it('deploys, with no parameters to set (ParametersStorage holds them), when the run deploys StakingV10 and StakingKPI, or keeps 10.1.0 or later; the activation waits for 998b', async () => {
    for (const reused of [{}, { StakingV10: '10.1.0', StakingKPI: '10.1.0' }, { StakingV10: '10.2.3', StakingKPI: '11.0.0' }] as Record<string, string>[]) {
      for (const [network, environment] of [
        ['hardhat', 'development'],
        ['base_sepolia_v10', 'testnet'],
        ['base_mainnet', 'mainnet'],
        ['gnosis_mainnet', 'mainnet'],
      ]) {
        const { hre, deployed, updates } = qisHre({ network, environment, reused });
        const lines = await captured(() => deployQueryInferenceStorage(hre as never));
        expect(deployed).to.deep.equal(['QueryInferenceStorage']);
        expect(updates).to.have.length(0);
        expect(lines).to.have.length(0);
      }
    }
  });

  it('warns loudly when the run keeps a StakingKPI below 10.1.0, whose views leave the pool out, and deploys', async () => {
    const { hre, deployed } = qisHre({
      network: 'base_sepolia_v10',
      environment: 'testnet',
      reused: { StakingV10: '10.1.0', StakingKPI: '10.0.2' },
    });
    const lines = await captured(() => deployQueryInferenceStorage(hre as never));
    expect(deployed).to.deep.equal(['QueryInferenceStorage']);
    expect(lines.join('\n')).to.match(/WARNING.*StakingKPI 10\.0\.2.*leave the query\/inference pool out.*contracts\.StakingKPI\.deployed to false/s);
  });

  it('on NeuroWeb mainnet, deploys nothing, sets nothing and reads nothing', async () => {
    const { hre, deployed, updates } = qisHre({ network: 'neuroweb_mainnet', environment: 'mainnet', reused: { StakingV10: '10.0.5' } });
    const lines = await captured(() => deployQueryInferenceStorage(hre as never));
    expect(deployed).to.have.length(0);
    expect(updates).to.have.length(0);
    expect(lines.join('\n')).to.contain(
      'neuroweb_mainnet: the query/inference pool is not deployed on this mainnet network ' +
        '(only on base_mainnet and gnosis_mainnet), so this step is skipped.',
    );
  });

  it("the marketplace settings of development, testnet and mainnet are ParametersStorage's, each with its getter and setter there, so a run of its step finds them all", () => {
    const parameters = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'deployments', 'parameters.json'), 'utf-8'),
    ) as Record<string, Record<string, Record<string, string>>>;
    const params = new Interface(abiOf('ParametersStorage'));
    const settings = {
      lambdaBps: '5000',
      maxItemsPerBatch: '256',
      maxGroupsPerBatch: '32',
      maxBudgetsPerSubscription: '16',
      subscriptionLeadEpochs: '1',
      baseServiceCapPerWindow: '0',
    };
    for (const environment of ['development', 'testnet', 'mainnet']) {
      const config = parameters[environment].ParametersStorage;
      expect(Object.fromEntries(Object.keys(settings).map((k) => [k, config[k]])), environment).to.deep.equal(settings);
      for (const getter of Object.keys(settings)) {
        expect(params.getFunction(getter), getter).to.not.equal(null);
        expect(params.getFunction(`set${getter[0].toUpperCase()}${getter.slice(1)}`), getter).to.not.equal(null);
      }
    }
    expect(new Interface(abiOf('QueryInferenceStorage')).getFunction('lambdaBps')).to.equal(null);
    expect(new Interface(abiOf('ServiceSubscriptionsStorage')).getFunction('setMaxBudgetsPerSubscription')).to.equal(null);
  });

  it('no environment or network sets a parameter of the two storages, which hold none; Gnosis mainnet keeps its quorum of 3, and Base takes the default of 2', () => {
    const parameters = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'deployments', 'parameters.json'), 'utf-8')) as Record<
      string,
      Record<string, unknown> & { overrides?: Record<string, Record<string, Record<string, string>>> }
    >;
    for (const [environment, scope] of Object.entries(parameters)) {
      for (const s of [scope, ...Object.values(scope.overrides ?? {})]) {
        expect(s, environment).to.not.have.property('QueryInferenceStorage');
        expect(s, environment).to.not.have.property('ServiceSubscriptionsStorage');
      }
    }
    const mainnet = parameters.mainnet;
    expect((mainnet.ParametersStorage as Record<string, string>).minimumRequiredSignatures).to.equal(undefined);
    expect(mainnet.overrides?.gnosis_mainnet?.ParametersStorage?.minimumRequiredSignatures).to.equal('3');
    expect(mainnet.overrides?.base_mainnet?.ParametersStorage?.minimumRequiredSignatures).to.equal(undefined);
  });
});

describe('@unit deploy/052g — ServiceSpendingStorage', () => {
  it('deploys it on development, on a testnet, and on Base and Gnosis mainnet, with no parameters and no reads', async () => {
    for (const [network, environment] of [
      ['hardhat', 'development'],
      ['base_sepolia_v10', 'testnet'],
      ['base_mainnet', 'mainnet'],
      ['gnosis_mainnet', 'mainnet'],
    ]) {
      const { hre, deployed, updates } = storageHre({ network, environment });
      const lines = await captured(() => deployServiceSpendingStorage(hre as never));
      expect(deployed, network).to.deep.equal(['ServiceSpendingStorage']);
      expect(updates).to.have.length(0);
      expect(lines).to.have.length(0);
    }
  });

  it('on NeuroWeb mainnet, as on any mainnet network but Base and Gnosis, deploys nothing', async () => {
    for (const network of ['neuroweb_mainnet', 'another_mainnet']) {
      const { hre, deployed, updates } = storageHre({ network, environment: 'mainnet' });
      const lines = await captured(() => deployServiceSpendingStorage(hre as never));
      expect(deployed).to.have.length(0);
      expect(updates).to.have.length(0);
      expect(lines.join('\n')).to.contain(
        `[ServiceSpendingStorage] ${network}: Conviction Account service spending is not deployed on this ` +
          'mainnet network (only on base_mainnet and gnosis_mainnet), so this step is skipped.',
      );
    }
  });

  it('has no parameters in deployments/parameters.json, its cap being ParametersStorage\'s, and runs after the check of the builds', () => {
    const parameters = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'deployments', 'parameters.json'), 'utf-8'));
    for (const environment of Object.keys(parameters)) {
      expect(parameters[environment].ServiceSpendingStorage, environment).to.equal(undefined);
    }
    for (const environment of ['development', 'testnet', 'mainnet']) {
      expect(parameters[environment].ParametersStorage.baseServiceCapPerWindow, environment).to.equal('0');
    }
    expect(deployServiceSpendingStorage.dependencies).to.deep.equal(['ServiceSpendingBuilds', 'Hub', 'Chronos', 'ParametersStorage']);
    expect(deployServiceSpendingStorage.tags).to.have.members(['ServiceSpendingStorage', 'v10']);
  });
});

describe('@unit deploy/998b — the activation of the query/inference pool', () => {
  const qisInterface = new Interface(abiOf('QueryInferenceStorage'));

  const activationHre = (opts: { network?: string; environment?: string; activation?: bigint; currentEpoch?: bigint; deployed?: boolean } = {}) => {
    const forwarded: Array<[string, string]> = [];
    const qis = { interface: qisInterface, activationEpoch: async () => opts.activation ?? 0n };
    const contracts: Record<string, { evmAddress: string }> = { Hub: { evmAddress: HUB }, Chronos: { evmAddress: CHRONOS } };
    if (opts.deployed !== false) contracts.QueryInferenceStorage = { evmAddress: QIS };
    const hre = {
      network: { name: opts.network ?? 'hardhat', config: { environment: opts.environment ?? 'development' } },
      ethers: {
        getContractAt: async (name: string, address: string) => {
          if (name === 'QueryInferenceStorage' && address === QIS) return qis;
          if (name === 'Chronos' && address === CHRONOS) return { getCurrentEpoch: async () => opts.currentEpoch ?? 7n };
          if (name === 'Hub' && address === HUB) {
            return {
              forwardCall: async (target: string, data: string) => {
                forwarded.push([target, data]);
                return { wait: async () => undefined };
              },
            };
          }
          throw new Error(`unexpected getContractAt(${name}, ${address})`);
        },
      },
      helpers: { contractDeployments: { contracts } },
    };
    return { hre, forwarded };
  };

  it('on development, once every contract is registered and initialized, sets the activation epoch to the current epoch', async () => {
    for (const network of ['hardhat', 'localhost']) {
      const { hre, forwarded } = activationHre({ network, currentEpoch: 7n });
      const lines = await captured(() => activateQueryInference(hre as never));
      expect(forwarded).to.deep.equal([[QIS, qisInterface.encodeFunctionData('setActivationEpoch', [7n])]]);
      expect(lines.join('\n')).to.match(/activationEpoch set to the deployment epoch, 7/);
    }
    expect(activateQueryInference.runAtTheEnd).to.equal(true);
    expect(activateQueryInference.dependencies).to.include.members(['QueryInferenceStorage', 'QueryInferenceSettlement', 'StakingV10']);
  });

  it('on development, leaves an activation epoch already set as it is', async () => {
    const { hre, forwarded } = activationHre({ activation: 3n, currentEpoch: 9n });
    await captured(() => activateQueryInference(hre as never));
    expect(forwarded).to.have.length(0);
  });

  it('on a testnet, and on Base and Gnosis mainnet, leaves the activation epoch unset and says how to set it', async () => {
    for (const [network, environment] of [
      ['base_sepolia_v10', 'testnet'],
      ['base_mainnet', 'mainnet'],
      ['gnosis_mainnet', 'mainnet'],
    ]) {
      const { hre, forwarded } = activationHre({ network, environment });
      const lines = await captured(() => activateQueryInference(hre as never));
      expect(forwarded).to.have.length(0);
      const said = lines.join('\n');
      expect(said).to.match(new RegExp(`${network}: activationEpoch stays unset`));
      expect(said).to.include('setActivationEpoch accepts the current epoch or a later one, once.');
      expect(said).to.include('The current epoch opens the marketplace now; current + 1 waits for the next epoch');
      expect(said).not.to.include('currentEpoch + 1');
    }
  });

  it('does nothing where the pool is not deployed: on NeuroWeb mainnet, and in a run without it', async () => {
    for (const opts of [{ network: 'neuroweb_mainnet', environment: 'mainnet' }, { deployed: false }]) {
      const { hre, forwarded } = activationHre(opts);
      const lines = await captured(() => activateQueryInference(hre as never));
      expect(forwarded).to.have.length(0);
      expect(lines).to.have.length(0);
    }
  });
});

describe('@unit deploy/052f — QueryInferenceSettlement', () => {
  const qsHre = (opts: { network: string; environment: string }) => {
    const deployed: string[] = [];
    const hre = {
      network: { name: opts.network, config: { environment: opts.environment } },
      helpers: {
        deploy: async ({ newContractName }: { newContractName: string }) => {
          deployed.push(newContractName);
        },
      },
    };
    return { hre, deployed };
  };

  it('deploys it on development, on a testnet, and on Base and Gnosis mainnet, with no parameters of its own', async () => {
    for (const where of [
      { network: 'hardhat', environment: 'development' },
      { network: 'localhost', environment: 'development' },
      { network: 'base_sepolia_v10', environment: 'testnet' },
      { network: 'base_mainnet', environment: 'mainnet' },
      { network: 'gnosis_mainnet', environment: 'mainnet' },
    ]) {
      const { hre, deployed } = qsHre(where);
      const lines = await captured(() => deployQueryInferenceSettlement(hre as never));
      expect(deployed).to.deep.equal(['QueryInferenceSettlement']);
      expect(lines).to.have.length(0);
    }
  });

  it('on NeuroWeb mainnet, deploys nothing', async () => {
    const { hre, deployed } = qsHre({ network: 'neuroweb_mainnet', environment: 'mainnet' });
    const lines = await captured(() => deployQueryInferenceSettlement(hre as never));
    expect(deployed).to.have.length(0);
    expect(lines.join('\n')).to.contain(
      'neuroweb_mainnet: the query/inference pool is not deployed on this mainnet network ' +
        '(only on base_mainnet and gnosis_mainnet), so this step is skipped.',
    );
  });

  it('runs after every storage it wires', () => {
    expect(deployQueryInferenceSettlement.dependencies).to.include.members([
      'QueryInferenceStorage',
      'ServiceSubscriptionsStorage',
      'Chronos',
      'IdentityStorage',
      'ProfileStorage',
      'ShardingTableStorage',
      'RandomSamplingStorage',
      'ConvictionStakingStorage',
      'ParametersStorage',
    ]);
  });
});

describe('@unit deploy/998 — the Hub transaction, sent or printed for the Hub owner', () => {
  withoutStateResetVariable();
  const hubInterface = new Interface(abiOf('Hub'));
  const paramsInterface = new Interface(abiOf('ParametersStorage'));
  const lists = () => ({
    newContracts: [
      { name: 'ServiceSubscriptionsStorage', addr: SSS },
      { name: 'ServiceSubscriptions', addr: SS },
    ],
    newAssetStorageContracts: [],
    contractsForReinitialization: [SS],
    setParametersEncodedData: [
      {
        contractName: 'ParametersStorage',
        encodedData: [paramsInterface.encodeFunctionData('setMaxBudgetsPerSubscription', [12n])],
      },
    ],
  });

  /** The line the mocked Hub logs as the transaction goes, so a test can tell what was printed before. */
  const SENDS = '(the Hub transaction goes here)';
  const TX_HASH = `0x${'ab'.repeat(32)}`;

  /**
   * A run's step 998 on a testnet. Where `named` is given, the deployments file
   * records the Hub as deployed and the Hub names the contracts of `named`, at
   * those addresses, for the check of the storages its transaction would start
   * over; otherwise that check reads nothing.
   */
  function hubHre(opts: {
    environment?: string;
    multisigOwners?: string[] | 'reverts';
    noChanges?: boolean;
    fails?: 'send' | 'mined';
    named?: Record<string, string>;
  }) {
    const sent: unknown[][] = [];
    const l = opts.noChanges
      ? { newContracts: [], newAssetStorageContracts: [], contractsForReinitialization: [], setParametersEncodedData: [] }
      : lists();
    const hub = {
      interface: hubInterface,
      owner: async () => HUB_OWNER,
      'isContract(string)': async (name: string) => opts.named?.[name] !== undefined,
      getContractAddress: async (name: string) => opts.named?.[name],
      setAndReinitializeContracts: async (...args: unknown[]) => {
        console.log(SENDS);
        if (opts.fails === 'send') throw new Error('execution reverted: an initializer reverted');
        sent.push(args);
        return {
          hash: TX_HASH,
          wait: async () => {
            if (opts.fails === 'mined') throw new Error('transaction execution reverted');
            return { blockNumber: 1234, status: 1, gasUsed: 3_056_592n };
          },
        };
      },
    };
    const hre = {
      network: { name: 'base_sepolia_v10', config: { environment: opts.environment ?? 'testnet' } },
      getNamedAccounts: async () => ({ deployer: DEPLOYER }),
      ethers: {
        getContractAt: async (nameOrAbi: unknown) => {
          if (nameOrAbi === 'Hub') return hub;
          return {
            getOwners: async () => {
              if (opts.multisigOwners === undefined || opts.multisigOwners === 'reverts') {
                throw new Error('execution reverted');
              }
              return opts.multisigOwners;
            },
          };
        },
      },
      helpers: {
        ...l,
        newHashFunctions: [],
        newScoreFunctions: [],
        getAbi: (name: string) => abiOf(name),
        contractDeployments: {
          contracts: {
            Hub: { evmAddress: HUB, ...(opts.named ? { deployed: true } : {}) },
            ServiceSubscriptionsStorage: { evmAddress: SSS },
            ServiceSubscriptions: { evmAddress: SS },
          },
        },
      },
    };
    return { hre, sent };
  }

  /** Run 998 with console.log captured: what it printed, and what it threw. */
  async function run998(hre: unknown): Promise<{ lines: string[]; error?: Error }> {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '));
    try {
      await initializeContracts(hre as never);
      return { lines };
    } catch (error) {
      return { lines, error: error as Error };
    } finally {
      console.log = original;
    }
  }

  /** The path that sends: the transaction, decoded, before it goes; its hash and block after; nothing to send by hand. */
  function expectPrintedThenSent(lines: string[], sent: unknown[][], deployer: string) {
    const header = lines.findIndex((x) => x.includes('may call Hub.setAndReinitializeContracts'));
    expect(header).to.be.greaterThan(-1);
    expect(lines[header]).to.contain(`The deployer ${deployer} may call`).and.to.contain(`the Hub owner ${HUB_OWNER}`);
    const sends = lines.indexOf(SENDS);
    for (const printed of [
      `to:    ${HUB}`,
      'ServiceSubscriptionsStorage -> ' + SSS,
      `1. ${SS} (ServiceSubscriptions)`,
      'ParametersStorage.setMaxBudgetsPerSubscription(12)',
    ]) {
      const at = lines.findIndex((x) => x.includes(printed));
      expect(at, printed).to.be.greaterThan(header);
      expect(at, printed).to.be.lessThan(sends);
    }
    // The calldata it prints is the transaction it sends.
    const data = lines.find((x) => x.startsWith('[Hub]   data:  '))!.slice('[Hub]   data:  '.length);
    expect(data).to.equal(hubInterface.encodeFunctionData('setAndReinitializeContracts', sent[0]));
    expect(lines.indexOf(`[Hub] Sent: ${TX_HASH}. Waiting for it to be mined.`)).to.be.greaterThan(sends);
    expect(lines).to.include(`[Hub] Mined: ${TX_HASH} in block 1234, status 1, gas used 3056592.`);
    expect(lines.join('\n')).to.not.match(/Hub owner transaction \(JSON\)|Send it before any further deploy run/);
  }

  it('sends it when the deployer is the Hub owner, printing it first, decoded, and its hash and block once mined', async () => {
    const { hre, sent } = hubHre({});
    (hre as { getNamedAccounts: () => Promise<{ deployer: string }> }).getNamedAccounts = async () => ({
      deployer: HUB_OWNER,
    });
    const { lines, error } = await run998(hre);
    expect(error).to.equal(undefined);
    expect(sent).to.have.length(1);
    expectPrintedThenSent(lines, sent, HUB_OWNER);
  });

  it('sends it the same way when the deployer is an owner the multisig Hub owner reports', async () => {
    const { hre, sent } = hubHre({ multisigOwners: ['0x2000000000000000000000000000000000000009', DEPLOYER] });
    const { lines, error } = await run998(hre);
    expect(error).to.equal(undefined);
    expect(sent).to.have.length(1);
    expectPrintedThenSent(lines, sent, DEPLOYER);
  });

  it('when the transaction it sends does not go, or does not complete, prints it to send by hand and throws', async () => {
    for (const fails of ['send', 'mined'] as const) {
      const { hre } = hubHre({ multisigOwners: [DEPLOYER], fails });
      const { lines, error } = await run998(hre);
      expect(error?.message, fails).to.equal(
        fails === 'send' ? 'execution reverted: an initializer reverted' : 'transaction execution reverted',
      );
      const out = lines.join('\n');
      if (fails === 'send') {
        expect(out).to.contain('[Hub] The Hub transaction was not sent: execution reverted: an initializer reverted');
        expect(out).to.not.contain('[Hub] Sent:');
      } else {
        expect(out).to.contain(`[Hub] Sent: ${TX_HASH}`);
        expect(out).to.contain(
          `[Hub] The Hub transaction ${TX_HASH} did not complete: transaction execution reverted. Look it up first`,
        );
        expect(out).to.not.contain('[Hub] Mined:');
      }
      expect(out).to.contain('until this transaction is sent, by the deployer again or by the Hub owner');
      expect(out).to.match(/Send it before any further deploy run on this network/);
      const json = lines.find((x) => x.includes('Hub owner transaction (JSON): '))!;
      const tx = JSON.parse(json.split('Hub owner transaction (JSON): ')[1]);
      expect(tx.to).to.equal(HUB);
      expect(tx.value).to.equal('0');
      const decoded = hubInterface.decodeFunctionData('setAndReinitializeContracts', tx.data);
      expect(decoded[0].map((c: ethers.Result) => [c[0], c[1]])).to.deep.equal(
        lists().newContracts.map((c) => [c.name, c.addr]),
      );
      expect([...decoded[2]]).to.deep.equal(lists().contractsForReinitialization);
    }
  });

  it('otherwise sends nothing, and prints the transaction and what it does', async () => {
    for (const multisigOwners of ['reverts', ['0x2000000000000000000000000000000000000009']] as const) {
      const { hre, sent } = hubHre({ multisigOwners: multisigOwners as string[] | 'reverts' });
      const lines = await captured(() => initializeContracts(hre as never));
      expect(sent).to.have.length(0);

      const out = lines.join('\n');
      expect(out).to.match(/cannot call Hub\.setAndReinitializeContracts/);
      expect(out).to.not.match(/may call Hub|\[Hub\] Sent:/);
      expect(lines).to.not.include(SENDS);
      expect(out).to.contain(`to:    ${HUB}`);
      expect(out).to.contain('ServiceSubscriptionsStorage -> ' + SSS);
      expect(out).to.contain(`1. ${SS} (ServiceSubscriptions)`);
      expect(out).to.contain('ParametersStorage.setMaxBudgetsPerSubscription(12)');
      expect(out).to.match(/Send it before any further deploy run on this network/);

      const json = lines.find((x) => x.includes('Hub owner transaction (JSON): '))!;
      const tx = JSON.parse(json.split('Hub owner transaction (JSON): ')[1]);
      expect(tx.to).to.equal(HUB);
      expect(tx.value).to.equal('0');
      const decoded = hubInterface.decodeFunctionData('setAndReinitializeContracts', tx.data);
      const l = lists();
      expect(decoded[0].map((c: ethers.Result) => [c[0], c[1]])).to.deep.equal(
        l.newContracts.map((c) => [c.name, c.addr]),
      );
      expect(decoded[1]).to.have.length(0);
      expect([...decoded[2]]).to.deep.equal(l.contractsForReinitialization);
      expect(decoded[3][0][0]).to.equal('ParametersStorage');
      expect([...decoded[3][0][1]]).to.deep.equal(l.setParametersEncodedData[0].encodedData);
    }
  });

  it('decodes the marketplace settings it forwards to ParametersStorage', async () => {
    const { hre } = hubHre({ multisigOwners: 'reverts' });
    const helpers = (hre as unknown as { helpers: Record<string, unknown> }).helpers;
    (helpers.newContracts as unknown[]).push({ name: 'QueryInferenceStorage', addr: QIS });
    (helpers.setParametersEncodedData as unknown[]).push({
      contractName: 'ParametersStorage',
      encodedData: [
        paramsInterface.encodeFunctionData('setMaxItemsPerBatch', [256n]),
        paramsInterface.encodeFunctionData('setLambdaBps', [5_000n]),
        paramsInterface.encodeFunctionData('setSubscriptionLeadEpochs', [1n]),
        paramsInterface.encodeFunctionData('setBaseServiceCapPerWindow', [0n]),
      ],
    });
    (helpers.contractDeployments as { contracts: Record<string, unknown> }).contracts.QueryInferenceStorage = {
      evmAddress: QIS,
    };
    const out = (await captured(() => initializeContracts(hre as never))).join('\n');
    expect(out).to.contain('QueryInferenceStorage -> ' + QIS);
    expect(out).to.not.contain(`(QueryInferenceStorage)`);
    expect(out).to.contain('ParametersStorage.setMaxItemsPerBatch(256)');
    expect(out).to.contain('ParametersStorage.setLambdaBps(5000)');
    expect(out).to.contain('ParametersStorage.setSubscriptionLeadEpochs(1)');
    expect(out).to.contain('ParametersStorage.setBaseServiceCapPerWindow(0)');
  });

  it('first checks again that a storage the transaction would start over may be: refused, it prints and sends nothing; allowed, it says so before the transaction', async () => {
    const OLD_SSS = '0x3000000000000000000000000000000000000004';
    for (const deployer of [HUB_OWNER, DEPLOYER]) {
      // The Hub names another ServiceSubscriptionsStorage, and the variable does not name the network.
      const refused = hubHre({ named: { ServiceSubscriptionsStorage: OLD_SSS } });
      (refused.hre as { getNamedAccounts: () => Promise<{ deployer: string }> }).getNamedAccounts = async () => ({
        deployer,
      });
      const { lines, error } = await run998(refused.hre);
      expect(error?.message, deployer).to.contain(
        "This run's Hub transaction would register a new, empty storage in place of the ServiceSubscriptionsStorage " +
          `at ${OLD_SSS} the Hub names on base_sepolia_v10, which starts its state over`,
      );
      expect(error?.message, deployer).to.contain(
        'So step 998 neither prints nor sends the Hub transaction: nothing this run deployed is registered',
      );
      expect(refused.sent, deployer).to.have.length(0);
      expect(lines.join('\n'), deployer).to.not.match(/\[Hub\]   to:|Hub owner transaction \(JSON\)|\(the Hub transaction goes here\)/);
      // The variable names the network: it goes on, and says what it starts over before the transaction.
      const allowed = hubHre({ named: { ServiceSubscriptionsStorage: OLD_SSS } });
      (allowed.hre as { getNamedAccounts: () => Promise<{ deployer: string }> }).getNamedAccounts = async () => ({
        deployer,
      });
      const result = await withStateReset('base_sepolia_v10', () => run998(allowed.hre));
      expect(result.error, deployer).to.equal(undefined);
      const said = result.lines.findIndex((x) => x.startsWith('[DKG_MARKETPLACE_STATE_RESET] '));
      expect(said, deployer).to.be.greaterThan(-1);
      expect(said, deployer).to.be.lessThan(result.lines.findIndex((x) => x.includes(`to:    ${HUB}`)));
      expect(allowed.sent, deployer).to.have.length(deployer === HUB_OWNER ? 1 : 0);
    }
  });

  it('sends nothing in development, or when nothing changed', async () => {
    for (const opts of [{ environment: 'development' }, { noChanges: true }]) {
      const { hre, sent } = hubHre(opts);
      const lines = await captured(() => initializeContracts(hre as never));
      expect(sent).to.have.length(0);
      expect(lines.some((x) => x.startsWith('[Hub]'))).to.equal(false);
    }
  });
});
