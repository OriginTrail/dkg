// Unit test for the OT-RFC-76 deploy steps and fill helpers: 050a deploys
// ContextGraphPublisherStorage once (it holds the lists, so a redeploy is
// refused), and on a live network only in the run that switches ContextGraphs;
// 051 queues the network's audited extras, and only those, into the
// 998 Hub transaction of the run that first deploys the storage, never again;
// the lists of the other existing graphs are written after the switch in
// bounded batches (runFillBatches, scripts/fill-context-graph-publishers.ts).
// Exercised against a mocked HRE: no chain. A new contract's deployment is
// mocked; one the deployment record names as deployed goes through the real
// Helpers.deploy, which decides whether the Hub batch initializes it again.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { expect } from 'chai';
import { Interface } from 'ethers';

import preflight from '../deploy/active/000a_prepare_context_graph_switch';
import deployStorageFn from '../deploy/active/050a_deploy_context_graph_publisher_storage';
import deployFn from '../deploy/active/051_deploy_context_graphs';
import deployKal from '../deploy/active/052_deploy_knowledge_assets_lifecycle';
import initializeContracts from '../deploy/active/998_initialize_contracts';
import {
  existingGraphExtrasCalls,
  loadExtraPublishers,
  resumePublisherSwitch,
  runFillBatches,
} from '../utils/context-graph-publisher-fill';
import { Helpers } from '../utils/helpers';

const abiOf = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'abi', `${name}.json`), 'utf-8'));
const ABI = abiOf('ContextGraphs');
const iface = new Interface(ABI);
const EXTRA = '0x294cC3E9A1e34A4F2BAeAeb420290D0313Cf70ee';
const STORE = '0x' + '11'.repeat(20);
const FACADE = '0x' + '33'.repeat(20);
const OLD_FACADE = '0x' + '66'.repeat(20);
const KAL = '0x' + '44'.repeat(20);

function buildMockHre(opts: {
  environment: string;
  /** Contracts this run registers through the Hub batch (helpers.newContracts). */
  newContracts?: string[];
  /** Deployments-file entries: name -> recorded "deployed" flag. */
  recorded?: Record<string, boolean>;
  /** null models a recorded deployment still awaiting the Hub transaction. */
  registeredStore?: string | null;
  stagedCode?: string;
  stagedHub?: string;
  roster?: string[];
  networkName?: string;
}) {
  const deployed: string[] = [];
  const batches: unknown[][] = [];
  const setParametersEncodedData: { contractName: string; encodedData: string[] }[] = [];
  const recorded = opts.recorded ?? {};
  const registered = opts.registeredStore === undefined
    ? (recorded.ContextGraphPublisherStorage ? STORE : null)
    : opts.registeredStore;
  const hre = {
    config: { paths: { deployments: path.join(__dirname, '..', 'deployments') } },
    getNamedAccounts: async () => ({ deployer: EXTRA }),
    artifacts: { readArtifact: async () => ({ deployedBytecode: '0x1234' }) },
    ethers: {
      provider: { getCode: async () => opts.stagedCode ?? '0x1234' },
      getContractAt: async (_abi: unknown, address?: string) => ({
        getAddress: async () => address,
        hub: async () => opts.stagedHub ?? '0x' + '22'.repeat(20),
        'isContract(string)': async (name: string) => name === 'ContextGraphPublisherStorage' && registered !== null,
        getContractAddress: async (name: string) => name === 'KnowledgeAssetsLifecycle' ? KAL : name === 'ContextGraphs' ? OLD_FACADE : registered,
        getAssetStorageAddress: async () => '0x' + '55'.repeat(20),
        getLatestContextGraphId: async () => 30n,
        getPublishPolicy: async () => [0n],
        getContextGraphOwner: async () => STORE,
        getParticipantAgents: async () => opts.roster ?? [],
        owner: async () => EXTRA,
        interface: new Interface(abiOf('Hub')),
        setAndReinitializeContracts: async (...args: unknown[]) => {
          batches.push(args);
          return { hash: '0x123', wait: async () => ({ status: 1, blockNumber: 1, gasUsed: 1n }) };
        },
      }),
    },
    network: { name: opts.networkName ?? 'base_mainnet', config: { environment: opts.environment } },
    helpers: {
      contractDeployments: {
        contracts: {
          Hub: { evmAddress: '0x' + '22'.repeat(20) },
          ContextGraphs: { evmAddress: recorded.ContextGraphs ? FACADE : OLD_FACADE },
          ...('ContextGraphPublisherStorage' in recorded ? { ContextGraphPublisherStorage: { evmAddress: STORE } } : {}),
          ...('KnowledgeAssetsLifecycle' in recorded ? { KnowledgeAssetsLifecycle: { evmAddress: KAL } } : {}),
        },
      },
      inConfig: (name: string) => name in recorded,
      isDeployed: (name: string) => recorded[name] === true,
      deploy: async (params: { newContractName: string; newContractNameInHub?: string }) => {
        const { newContractName } = params;
        deployed.push(newContractName);
        // A recorded contract goes through the real helper, which queues it for
        // initialization by its ABI: the switch's KnowledgeAssetsLifecycle comes from there.
        if (hre.helpers.isDeployed(params.newContractNameInHub ?? newContractName)) {
          await Helpers.prototype.deploy.call(hre.helpers as never, params);
          return;
        }
        const addr = newContractName === 'ContextGraphs' ? FACADE : newContractName === 'KnowledgeAssetsLifecycle' ? KAL : STORE;
        if (hre.helpers.hasFunction(newContractName, 'initialize')) hre.helpers.contractsForReinitialization.push(addr);
        if (!hre.helpers.newContracts.some((c) => c.name === newContractName)) {
          hre.helpers.newContracts.push({ name: newContractName, addr });
        }
      },
      hasFunction: (name: string, fn: string) => Helpers.prototype.hasFunction.call(hre.helpers as never, name, fn),
      contractsForReinitialization: [] as string[],
      newAssetStorageContracts: [],
      newHashFunctions: [],
      newScoreFunctions: [],
      getAbi: abiOf,
      newContracts: (opts.newContracts ?? []).map((name) => ({ name, addr: '0x' + '11'.repeat(20) })),
      setParametersEncodedData,
    },
  };
  // The real Helpers.deploy reads the HRE from its helpers.
  Object.assign(hre.helpers, { hre });
  return { hre, deployed, setParametersEncodedData, batches };
}

const decode = (data: string) => iface.parseTransaction({ data })!;

/** Run `body` with a temporary extras file for a network no one else uses, then remove it. */
async function withExtrasFile(contents: object, body: (networkName: string) => Promise<void>) {
  const networkName = `ot_rfc_76_test_${process.pid}_${Date.now()}`;
  const file = path.join(__dirname, '..', 'deployments', `${networkName}_ot_rfc_76_extra_publishers.json`);
  fs.writeFileSync(file, JSON.stringify(contents));
  try {
    await body(networkName);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

describe('@unit deploy/050a + 051 — OT-RFC-76 publisher storage and existing-graph fill', () => {
  it('051 queues the audited extras, and nothing else, in the run that first deploys the storage', async () => {
    await withExtrasFile({ contextGraphIds: ['23'], publishers: [EXTRA] }, async (networkName) => {
      const { hre, deployed, setParametersEncodedData, batches } = buildMockHre({
        environment: 'mainnet',
        networkName,
        recorded: { ContextGraphs: false, KnowledgeAssetsLifecycle: true },
      });
      await preflight(hre as never);
      await deployStorageFn(hre as never);
      await deployFn(hre as never);
      const incomplete = await Promise.resolve(initializeContracts(hre as never)).catch((error: Error) => error);
      expect(String(incomplete)).to.contain('KnowledgeAssetsLifecycle');
      expect(batches).to.have.length(0);
      await deployKal(hre as never);
      await initializeContracts(hre as never);
      expect(deployed).to.deep.equal(['ContextGraphPublisherStorage', 'ContextGraphs', 'KnowledgeAssetsLifecycle']);
      expect(batches).to.deep.equal([[
        [{ name: 'ContextGraphPublisherStorage', addr: STORE }, { name: 'ContextGraphs', addr: FACADE }],
        [], [FACADE, KAL], setParametersEncodedData,
      ]]);
      expect(setParametersEncodedData).to.have.length(1);
      expect(setParametersEncodedData[0].contractName).to.equal('ContextGraphs');
      const calls = setParametersEncodedData[0].encodedData.map(decode);
      expect(calls.map((c) => c.name)).to.deep.equal(['addExistingGraphPublishers']);
      expect(calls[0].args[0]).to.deep.equal([23n]);
      expect(calls[0].args[1]).to.deep.equal([EXTRA]);
    });
  });

  it('051 queues nothing without an extras file: the fill runs after the switch, in batches', async () => {
    const { hre, deployed, setParametersEncodedData } = buildMockHre({
      environment: 'mainnet',
      networkName: `ot_rfc_76_no_extras_${process.pid}`,
      newContracts: ['ContextGraphPublisherStorage', 'ContextGraphs'],
    });
    await preflight(hre as never);
    await deployFn(hre as never);
    expect(deployed).to.deep.equal(['ContextGraphs']);
    expect(setParametersEncodedData).to.have.length(0);
  });

  it('051 queues nothing for a later facade upgrade, even with an extras file', async () => {
    await withExtrasFile({ contextGraphIds: ['23'], publishers: [EXTRA] }, async (networkName) => {
      const { hre, deployed, setParametersEncodedData } = buildMockHre({
        environment: 'mainnet',
        networkName,
        newContracts: ['ContextGraphs'],
        recorded: { ContextGraphPublisherStorage: true },
      });
      await preflight(hre as never);
      await deployFn(hre as never);
      expect(deployed).to.deep.equal(['ContextGraphs']);
      expect(setParametersEncodedData).to.have.length(0);
    });
  });

  it('051 queues nothing when neither contract is new (no swap)', async () => {
    const { hre, setParametersEncodedData } = buildMockHre({ environment: 'testnet', recorded: { ContextGraphs: true } });
    await deployFn(hre as never);
    expect(setParametersEncodedData).to.have.length(0);
  });

  it('051 queues nothing on development networks, which register and initialize at once', async () => {
    await withExtrasFile({ contextGraphIds: ['23'], publishers: [EXTRA] }, async (networkName) => {
      const { hre, setParametersEncodedData } = buildMockHre({
        environment: 'development',
        networkName,
        newContracts: ['ContextGraphPublisherStorage', 'ContextGraphs'],
      });
      await deployFn(hre as never);
      expect(setParametersEncodedData).to.have.length(0);
    });
  });

  it('050a deploys the storage the first time, and refuses to redeploy a recorded one on a live network', async () => {
    const first = buildMockHre({ environment: 'mainnet' });
    await preflight(first.hre as never);
    await deployStorageFn(first.hre as never);
    expect(first.deployed).to.deep.equal(['ContextGraphPublisherStorage']);

    const flipped = buildMockHre({ environment: 'mainnet', recorded: { ContextGraphPublisherStorage: false } });
    let refusal: unknown;
    try {
      await deployStorageFn(flipped.hre as never);
    } catch (error) {
      refusal = error;
    }
    expect(String(refusal)).to.contain('must never be redeployed');
    expect(flipped.deployed).to.deep.equal([]);

    // Recorded and deployed: the helper skips it, as for every deployed contract.
    const kept = buildMockHre({ environment: 'mainnet', recorded: { ContextGraphPublisherStorage: true } });
    await deployStorageFn(kept.hre as never);
    expect(kept.deployed).to.deep.equal(['ContextGraphPublisherStorage']);

    // Development networks redeploy freely.
    const dev = buildMockHre({ environment: 'development', recorded: { ContextGraphPublisherStorage: false } });
    await deployStorageFn(dev.hre as never);
    expect(dev.deployed).to.deep.equal(['ContextGraphPublisherStorage']);
  });

  it('050a refuses a missing or stale local record and a staged store still awaiting Hub registration', async () => {
    for (const [recorded, registeredStore, reason] of [
      [{ ContextGraphs: false }, STORE, 'already registers'],
      [{ ContextGraphPublisherStorage: true }, EXTRA, 'already registers'],
      [{ ContextGraphPublisherStorage: true }, null, 'pending cutover'],
    ] as const) {
      const { hre, deployed } = buildMockHre({ environment: 'mainnet', recorded, registeredStore });
      const failure = await Promise.resolve(deployStorageFn(hre as never)).catch((error: Error) => error);
      expect(String(failure)).to.contain(reason);
      expect(deployed).to.deep.equal([]);
    }
  });

  it('rejects bad extras before staging either deployment and accepts a corrected run', async () => {
    await withExtrasFile({ contextGraphIds: ['23'], publishers: ['invalid'] }, async (networkName) => {
      const { hre, deployed, setParametersEncodedData } = buildMockHre({ environment: 'testnet', networkName });
      const run = async () => {
        await preflight(hre as never);
        await deployStorageFn(hre as never);
        await deployFn(hre as never);
      };
      const failure = await run().catch((error: Error) => error);
      expect(String(failure)).to.contain('invalid address');
      expect(deployed).to.deep.equal([]);
      const file = path.join(hre.config.paths.deployments, `${networkName}_ot_rfc_76_extra_publishers.json`);
      fs.writeFileSync(file, JSON.stringify({ contextGraphIds: ['23'], publishers: [EXTRA] }));
      await run();
      expect(deployed).to.deep.equal(['ContextGraphPublisherStorage', 'ContextGraphs']);
      expect(setParametersEncodedData).to.have.length(1);
      expect(decode(setParametersEncodedData[0].encodedData[0]).args[1]).to.deep.equal([EXTRA]);
    });
  });

  it('rejects nonexistent graphs and additions above the cap before staging the store', async () => {
    const full = Array.from({ length: 63 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'));
    for (const [id, reason] of [['31', 'unknown graph'], ['23', 'exceeds 64']]) {
      await withExtrasFile({ contextGraphIds: [id], publishers: [EXTRA] }, async (networkName) => {
        const { hre, deployed } = buildMockHre({ environment: 'mainnet', networkName, roster: full });
        const failure = await Promise.resolve(preflight(hre as never)).catch((error: Error) => error);
        expect(String(failure)).to.contain(reason);
        expect(deployed).to.have.length(0);
      });
    }
  });

  it('rejects seven individually valid 64-author lists that cannot fit in the activation transaction', async () => {
    const roster = Array.from({ length: 62 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'));
    const ids = ['1', '2', '3', '4', '5', '6', '7'];
    await withExtrasFile({ contextGraphIds: ids, publishers: ids.map(() => EXTRA) }, async (networkName) => {
      const { hre, deployed } = buildMockHre({ environment: 'mainnet', networkName, roster });
      const failure = await Promise.resolve(preflight(hre as never)).catch((error: Error) => error);
      expect(String(failure)).to.contain('transaction gas cap');
      expect(deployed).to.have.length(0);
    });
  });

  it('reuses the verified store after interruption before or after 051 and rebuilds the entire activation', async () => {
    await withExtrasFile({ contextGraphIds: ['23'], publishers: [EXTRA] }, async (networkName) => {
      for (const staged of [false, true]) {
        const { hre, deployed, setParametersEncodedData, batches } = buildMockHre({
          environment: 'testnet', networkName, registeredStore: null,
          recorded: { ContextGraphPublisherStorage: true, ContextGraphs: staged, KnowledgeAssetsLifecycle: true },
        });
        await resumePublisherSwitch(hre as never, STORE);
        await deployStorageFn(hre as never);
        await deployFn(hre as never);
        await deployKal(hre as never);
        await initializeContracts(hre as never);
        expect(deployed).not.to.include('ContextGraphPublisherStorage');
        expect(batches).to.deep.equal([[
          [{ name: 'ContextGraphPublisherStorage', addr: STORE }, { name: 'ContextGraphs', addr: FACADE }],
          [], [FACADE, KAL], setParametersEncodedData,
        ]]);
        expect(decode(setParametersEncodedData[0].encodedData[0]).args[1]).to.deep.equal([EXTRA]);
      }
    });
  });

  it('refuses an unverified staged contract or an already activated store on recovery', async () => {
    for (const [overrides, address, reason] of [
      [{}, EXTRA, 'recovery address'],
      [{ registeredStore: STORE }, STORE, 'activated store'],
      [{ stagedCode: '0x1235' }, STORE, 'unexpected bytecode'],
      [{ stagedHub: EXTRA }, STORE, 'different Hub'],
    ] as const) {
      const { hre, deployed } = buildMockHre({
        environment: 'mainnet', registeredStore: null, ...overrides,
        recorded: { ContextGraphPublisherStorage: true, ContextGraphs: false },
      });
      const failure = await resumePublisherSwitch(hre as never, address).catch((err: Error) => err);
      expect(String(failure)).to.contain(reason);
      expect(deployed).to.have.length(0);
      expect(hre.helpers.newContracts).to.have.length(0);
    }
  });

  it('rejects a tagged live switch before either address is staged', async () => {
    // No tag can select 998 or its companion preflight.
    expect(initializeContracts.tags ?? []).to.deep.equal([]);
    expect(preflight.tags ?? []).to.deep.equal([]);
    const { hre, deployed } = buildMockHre({ environment: 'testnet', recorded: { ContextGraphs: false } });
    const failure = await Promise.resolve(deployStorageFn(hre as never)).catch((error: Error) => error);
    expect(String(failure)).to.contain('without --tags');
    expect(deployed).to.deep.equal([]);
    const later = buildMockHre({ environment: 'testnet', recorded: { ContextGraphs: false, ContextGraphPublisherStorage: true } });
    const partial = await Promise.resolve(deployFn(later.hre as never)).catch((error: Error) => error);
    expect(String(partial)).to.contain('without --tags');
    expect(later.deployed).to.deep.equal([]);
  });

  it('050a deploys the storage on a live network only in the run that switches ContextGraphs', async () => {
    // A full deploy for something else, with ContextGraphs recorded as deployed:
    // no storage yet, so the switch run is still the one that first deploys it.
    const unrelated = buildMockHre({ environment: 'mainnet', recorded: { ContextGraphs: true } });
    await deployStorageFn(unrelated.hre as never);
    expect(unrelated.deployed).to.deep.equal([]);

    // The switch: ContextGraphs flipped to "deployed": false.
    const swap = buildMockHre({ environment: 'mainnet', recorded: { ContextGraphs: false } });
    await preflight(swap.hre as never);
    await deployStorageFn(swap.hre as never);
    expect(swap.deployed).to.deep.equal(['ContextGraphPublisherStorage']);

    // Development networks deploy it with everything else.
    const dev = buildMockHre({ environment: 'development', recorded: { ContextGraphs: true } });
    await deployStorageFn(dev.hre as never);
    expect(dev.deployed).to.deep.equal(['ContextGraphPublisherStorage']);
  });

  it('encodes the extras as one addExistingGraphPublishers call, and no call for none', () => {
    const calls = existingGraphExtrasCalls(ABI, { contextGraphIds: [23n, 31n], publishers: [EXTRA, EXTRA] }).map(
      decode,
    );
    expect(calls.map((c) => c.name)).to.deep.equal(['addExistingGraphPublishers']);
    expect(calls[0].args[0]).to.deep.equal([23n, 31n]);
    expect(calls[0].args[1]).to.deep.equal([EXTRA, EXTRA]);
    expect(existingGraphExtrasCalls(ABI, { contextGraphIds: [], publishers: [] })).to.deep.equal([]);
    expect(existingGraphExtrasCalls(ABI, undefined)).to.deep.equal([]);
  });

  it('reads the optional per-network extras file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-rfc-76-'));
    const file = path.join(dir, 'extras.json');
    expect(loadExtraPublishers(file)).to.equal(undefined);

    fs.writeFileSync(
      file,
      JSON.stringify({ contextGraphIds: ['23', 31], publishers: ['0x294cc3e9a1e34a4f2baeaeb420290d0313cf70ee', EXTRA] }),
    );
    expect(loadExtraPublishers(file)).to.deep.equal({
      contextGraphIds: [23n, 31n],
      publishers: [EXTRA, EXTRA],
    });

    fs.writeFileSync(file, JSON.stringify({ contextGraphIds: ['23'], publishers: [] }));
    expect(() => loadExtraPublishers(file)).to.throw('equal length');
    fs.writeFileSync(file, JSON.stringify({ contextGraphIds: ['23'], publishers: ['not-an-address'] }));
    expect(() => loadExtraPublishers(file)).to.throw();
    for (const invalid of [
      {},
      { contextGraphIds: [0], publishers: [EXTRA] },
      { contextGraphIds: [Number.MAX_SAFE_INTEGER + 1], publishers: [EXTRA] },
      { contextGraphIds: ['23'], publishers: ['0x' + '00'.repeat(20)] },
    ]) {
      fs.writeFileSync(file, JSON.stringify(invalid));
      expect(() => loadExtraPublishers(file)).to.throw();
    }
  });

  describe('runFillBatches', () => {
    /** Each graph costs `perGraph` gas, plus `base` per transaction. */
    function fakeChain(opts: { perGraph: bigint; base?: bigint; pending: bigint[] }) {
      const estimates: [bigint, bigint][] = [];
      const sent: [bigint, bigint, bigint][] = [];
      const count = (from: bigint, to: bigint) => BigInt(opts.pending.filter((id) => id >= from && id <= to).length);
      return {
        estimates,
        sent,
        estimate: async (from: bigint, to: bigint) => {
          estimates.push([from, to]);
          return (opts.base ?? 30_000n) + count(from, to) * opts.perGraph;
        },
        send: async (from: bigint, to: bigint, gas: bigint) => {
          sent.push([from, to, gas]);
        },
      };
    }

    it('sends ranges of at most batchSize pending graphs, in id order', async () => {
      const pending = [1n, 2n, 4n, 5n, 7n];
      const chain = fakeChain({ perGraph: 100_000n, pending });
      const ranges = await runFillBatches(pending, { batchSize: 2, maxGas: 12_000_000n, ...chain });
      expect(ranges).to.deep.equal([
        [1n, 2n],
        [4n, 5n],
        [7n, 7n],
      ]);
      expect(chain.sent.map(([from, to]) => [from, to])).to.deep.equal(ranges);
      expect(chain.sent[0][2]).to.equal(230_000n);
    });

    it('halves a range whose estimate is over the limit until it fits, and keeps the smaller size', async () => {
      // Twelve full graphs at about 3.3M each: 25 at once is far over 12M.
      const pending = Array.from({ length: 12 }, (_, i) => BigInt(i + 1));
      const chain = fakeChain({ perGraph: 3_300_000n, pending });
      const ranges = await runFillBatches(pending, { batchSize: 25, maxGas: 12_000_000n, ...chain });
      // 12 -> 6 -> 3 graphs per transaction (9.9M + base fits).
      expect(ranges).to.deep.equal([
        [1n, 3n],
        [4n, 6n],
        [7n, 9n],
        [10n, 12n],
      ]);
      for (const [, , gas] of chain.sent) expect(gas <= 12_000_000n).to.equal(true);
      // Two halvings were estimated and refused before the first send.
      expect(chain.estimates.slice(0, 3)).to.deep.equal([
        [1n, 12n],
        [1n, 6n],
        [1n, 3n],
      ]);
    });

    it('halves a range whose estimate fails, as one over the block gas limit does', async () => {
      const pending = [1n, 2n, 3n, 4n, 5n];
      const chain = fakeChain({ perGraph: 100_000n, pending });
      // The node refuses to estimate a range of more than two graphs.
      const estimate = async (from: bigint, to: bigint) => {
        if (to - from + 1n > 2n) throw new Error('gas required exceeds allowance');
        return chain.estimate(from, to);
      };
      const ranges = await runFillBatches(pending, { batchSize: 25, maxGas: 12_000_000n, ...chain, estimate });
      expect(ranges).to.deep.equal([
        [1n, 2n],
        [3n, 4n],
        [5n, 5n],
      ]);
    });

    it('stops with the node’s error when one graph alone fails to estimate', async () => {
      const chain = fakeChain({ perGraph: 100_000n, pending: [3n] });
      const estimate = async () => {
        throw new Error('execution reverted: ExistingGraphFillClosed()');
      };
      let failure: unknown;
      try {
        await runFillBatches([3n], { batchSize: 25, maxGas: 12_000_000n, ...chain, estimate });
      } catch (error) {
        failure = error;
      }
      expect(String(failure)).to.contain('ExistingGraphFillClosed');
      expect(chain.sent).to.deep.equal([]);
    });

    it('stops when one graph alone is over the limit, before sending it', async () => {
      const chain = fakeChain({ perGraph: 20_000_000n, pending: [3n] });
      let failure: unknown;
      try {
        await runFillBatches([3n], { batchSize: 25, maxGas: 12_000_000n, ...chain });
      } catch (error) {
        failure = error;
      }
      expect(String(failure)).to.contain('graph 3 alone needs');
      expect(chain.sent).to.deep.equal([]);
    });

    it('dedups and sorts the pending ids, and sends nothing for none', async () => {
      const pending = [9n, 3n, 3n, 5n];
      const chain = fakeChain({ perGraph: 100_000n, pending });
      const ranges = await runFillBatches(pending, { batchSize: 25, maxGas: 12_000_000n, ...chain });
      expect(ranges).to.deep.equal([[3n, 9n]]);

      const idle = fakeChain({ perGraph: 100_000n, pending: [] });
      expect(await runFillBatches([], { batchSize: 25, maxGas: 12_000_000n, ...idle })).to.deep.equal([]);
      expect(idle.estimates).to.deep.equal([]);
    });

    it('refuses a batch size that is not a positive integer', async () => {
      const chain = fakeChain({ perGraph: 1n, pending: [1n] });
      for (const batchSize of [0, -1, 2.5, Number.NaN]) {
        let failure: unknown;
        try {
          await runFillBatches([1n], { batchSize, maxGas: 12_000_000n, ...chain });
        } catch (error) {
          failure = error;
        }
        expect(String(failure)).to.contain('positive integer');
      }
      expect(chain.sent).to.deep.equal([]);
    });
  });
});
