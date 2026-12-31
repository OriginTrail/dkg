import 'hardhat-deploy';
import 'hardhat-deploy-ethers';
import '@nomicfoundation/hardhat-chai-matchers';
import { extendEnvironment, subtask } from 'hardhat/config';
import { TASK_NODE_SERVER_CREATED, TASK_TEST_GET_TEST_FILES } from 'hardhat/builtin-tasks/task-names';
import { lazyObject } from 'hardhat/plugins';
import { HardhatRuntimeEnvironment, HardhatUserConfig } from 'hardhat/types';
import type { Server } from 'http';
import * as path from 'path';

// Skip pure V8/V9 tests parked under test/archive/.
// Hardhat's default test-file scanner walks `paths.tests` recursively, so
// without an override the archived `.test.ts` files would still be picked up
// and fail at fixture deploy (their V8/V9 contracts are archived).
subtask(TASK_TEST_GET_TEST_FILES, async (_, { config }, runSuper) => {
  const files: string[] = await runSuper();
  const archiveRoot = path.join(config.paths.tests, 'archive') + path.sep;
  return files.filter((f) => !f.startsWith(archiveRoot));
});

// `hardhat node` closes a connection after 5 idle seconds. A deploy that was
// busy for that long then sends its next request on the closed connection and
// fails ("other side closed"), because a POST is not sent twice. Keep idle
// connections open: the node runs only as long as its test or devnet does.
subtask(TASK_NODE_SERVER_CREATED, async ({ server }, _, runSuper) => {
  (server as unknown as { _httpServer: Server })._httpServer.keepAliveTimeout = 0;
  await runSuper();
});

import { Helpers } from './utils/helpers';
import { rpc, accounts, mainnetAccounts } from './utils/network';

extendEnvironment((hre: HardhatRuntimeEnvironment) => {
  hre.helpers = lazyObject(() => new Helpers(hre));
});

const isCoverage = process.argv.includes('coverage');

const config: HardhatUserConfig = {
  defaultNetwork: 'hardhat',
  mocha: {
    forbidOnly: true,
    ...(process.env.DKG_MOCHA_REPORT ? {
      // Hardhat's pinned Mocha 10 JSON reporter creates parent directories and
      // writes this file. scripts/lib/__tests__/mocha-report.test.mjs exercises it.
      reporter: 'json',
      reporterOptions: { output: process.env.DKG_MOCHA_REPORT },
    } : {}),
  },
  namedAccounts: {
    deployer: 0,
    minter: 0,
  },
  networks: {
    localhost: {
      environment: 'development',
      url: rpc('localhost'),
      // true so a `hardhat deploy --network localhost` persists addresses for
      // standalone scripts (the migration rehearsal: mirror/migrate resolve via
      // getContract across processes). Harmless for other localhost use.
      saveDeployments: true,
    },
    hardhat: {
      environment: 'development',
      chainId: 31337,
      gas: 15_000_000,
      gasMultiplier: 1,
      blockGasLimit: 30_000_000,
      hardfork: 'shanghai',
      accounts: { count: 200 },
      throwOnTransactionFailures: true,
      throwOnCallFailures: true,
      loggingEnabled: false,
      allowUnlimitedContractSize: isCoverage,
      saveDeployments: false,
      mining: {
        auto: true,
        interval: 0,
      },
    },
    base_sepolia_v10: {
      environment: 'testnet',
      chainId: 84532,
      url: rpc('BASE_SEPOLIA_V10') || 'https://sepolia.base.org',
      accounts: accounts('BASE_SEPOLIA_V10'),
      saveDeployments: false,
    },
    base_mainnet: {
      environment: 'mainnet',
      chainId: 8453,
      url: rpc('BASE_MAINNET') || 'https://mainnet.base.org',
      gasPrice: 1_000_000_000,
      accounts: mainnetAccounts('BASE_MAINNET'),
      saveDeployments: false,
    },
    gnosis_mainnet: {
      environment: 'mainnet',
      chainId: 100,
      url: rpc('GNOSIS_MAINNET') || 'https://rpc.gnosischain.com',
      gasPrice: 3_000_000_000,
      accounts: mainnetAccounts('GNOSIS_MAINNET'),
      saveDeployments: false,
    },
    neuroweb_mainnet: {
      environment: 'mainnet',
      chainId: 2043,
      url: rpc('NEUROWEB_MAINNET') || 'https://astrosat-parachain-rpc.origin-trail.network',
      gasPrice: 1_000_000_000,
      accounts: mainnetAccounts('NEUROWEB_MAINNET'),
      saveDeployments: false,
    },
  },
  solidity: {
    compilers: [
      {
        version: '0.8.20',
        settings: {
          evmVersion: 'london',
          optimizer: {
            enabled: true,
            runs: 200,
            details: {
              peephole: true,
              inliner: true,
              jumpdestRemover: true,
              orderLiterals: true,
              deduplicate: true,
              cse: true,
              constantOptimizer: true,
              yul: true,
              yulDetails: {
                stackAllocation: true,
              },
            },
          },
          viaIR: true,
        },
      },
    ],
  },
  paths: {
    deployments: process.env.DKG_TEST_DEPLOYMENTS_DIR ?? './deployments',
    sources: './contracts',
    tests: './test',
    cache: './cache',
    artifacts: './artifacts',
    // Pin deploy roots to deploy/active/ so hardhat-deploy's recursive
    // scan does NOT discover scripts under deploy/archive/ (V8/V9 legacy
    // stack archived). hardhat-deploy 0.12.4 walks the root
    // recursively, so excluding the archive subdir requires an explicit
    // sibling-root layout rather than the default 'deploy' single root.
    deploy: ['deploy/active'],
  },
};

export default config;
