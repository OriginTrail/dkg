// Unit test for the OT-RFC-76 deploy steps: 050a deploys ContextGraphPublisherStorage
// once (it holds the lists, so a redeploy is refused), and 051 queues the one-time
// fill of the existing graphs' publisher lists, and its close, into the 998 Hub
// transaction of the run that first deploys the storage, never again. Exercised
// against a mocked HRE: no chain, no real deploy.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { expect } from 'chai';
import { Interface, MaxUint256 } from 'ethers';

import deployStorageFn from '../deploy/active/050a_deploy_context_graph_publisher_storage';
import deployFn from '../deploy/active/051_deploy_context_graphs';
import { existingGraphFillCalls, loadExtraPublishers } from '../utils/context-graph-publisher-fill';

const ABI = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'abi', 'ContextGraphs.json'), 'utf-8'));
const iface = new Interface(ABI);

function buildMockHre(opts: {
  environment: string;
  /** Contracts this run registers through the Hub batch (helpers.newContracts). */
  newContracts?: string[];
  /** Deployments-file entries: name -> recorded "deployed" flag. */
  recorded?: Record<string, boolean>;
  networkName?: string;
}) {
  const deployed: string[] = [];
  const setParametersEncodedData: { contractName: string; encodedData: string[] }[] = [];
  const recorded = opts.recorded ?? {};
  const hre = {
    network: { name: opts.networkName ?? 'base_mainnet', config: { environment: opts.environment } },
    helpers: {
      inConfig: (name: string) => name in recorded,
      isDeployed: (name: string) => recorded[name] === true,
      deploy: async ({ newContractName }: { newContractName: string }) => {
        deployed.push(newContractName);
      },
      getAbi: () => ABI,
      newContracts: (opts.newContracts ?? []).map((name) => ({ name, addr: '0x' + '11'.repeat(20) })),
      setParametersEncodedData,
    },
  };
  return { hre, deployed, setParametersEncodedData };
}

const decode = (data: string) => iface.parseTransaction({ data })!;

describe('@unit deploy/050a + 051 — OT-RFC-76 publisher storage and existing-graph fill', () => {
  it('051 queues fill(1, max) then close in the run that first deploys the storage on a live network', async () => {
    const { hre, deployed, setParametersEncodedData } = buildMockHre({
      environment: 'mainnet',
      newContracts: ['ContextGraphPublisherStorage', 'ContextGraphs'],
    });
    await deployFn(hre as never);

    expect(deployed).to.deep.equal(['ContextGraphs']);
    expect(setParametersEncodedData).to.have.length(1);
    expect(setParametersEncodedData[0].contractName).to.equal('ContextGraphs');
    const calls = setParametersEncodedData[0].encodedData.map(decode);
    expect(calls.map((c) => c.name)).to.deep.equal(['fillExistingGraphPublishers', 'closeExistingGraphFill']);
    expect(calls[0].args[0]).to.equal(1n);
    expect(calls[0].args[1]).to.equal(MaxUint256);
  });

  it('051 queues nothing for a later facade upgrade: the fill is closed and would revert the Hub batch', async () => {
    const { hre, deployed, setParametersEncodedData } = buildMockHre({
      environment: 'mainnet',
      newContracts: ['ContextGraphs'],
      recorded: { ContextGraphPublisherStorage: true },
    });
    await deployFn(hre as never);
    expect(deployed).to.deep.equal(['ContextGraphs']);
    expect(setParametersEncodedData).to.have.length(0);
  });

  it('051 queues nothing when neither contract is new (no swap)', async () => {
    const { hre, setParametersEncodedData } = buildMockHre({ environment: 'testnet' });
    await deployFn(hre as never);
    expect(setParametersEncodedData).to.have.length(0);
  });

  it('051 queues nothing on development networks, which keep the fill open for tests', async () => {
    const { hre, setParametersEncodedData } = buildMockHre({
      environment: 'development',
      newContracts: ['ContextGraphPublisherStorage', 'ContextGraphs'],
    });
    await deployFn(hre as never);
    expect(setParametersEncodedData).to.have.length(0);
  });

  it('050a deploys the storage the first time, and refuses to redeploy a recorded one on a live network', async () => {
    const first = buildMockHre({ environment: 'mainnet' });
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

  it('puts audited extras between the fill and the close', () => {
    const extra = '0x294cC3E9A1e34A4F2BAeAeb420290D0313Cf70ee';
    const calls = existingGraphFillCalls(ABI, { contextGraphIds: [23n], publishers: [extra] }).map(decode);
    expect(calls.map((c) => c.name)).to.deep.equal([
      'fillExistingGraphPublishers',
      'addExistingGraphPublishers',
      'closeExistingGraphFill',
    ]);
    expect(calls[1].args[0]).to.deep.equal([23n]);
    expect(calls[1].args[1]).to.deep.equal([extra]);
    // An empty extras file adds no call.
    expect(existingGraphFillCalls(ABI, { contextGraphIds: [], publishers: [] })).to.have.length(2);
  });

  it('reads the optional per-network extras file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-rfc-76-'));
    const file = path.join(dir, 'extras.json');
    expect(loadExtraPublishers(file)).to.equal(undefined);

    fs.writeFileSync(
      file,
      JSON.stringify({ contextGraphIds: ['23', 31], publishers: ['0x294cc3e9a1e34a4f2baeaeb420290d0313cf70ee', '0x294cC3E9A1e34A4F2BAeAeb420290D0313Cf70ee'] }),
    );
    expect(loadExtraPublishers(file)).to.deep.equal({
      contextGraphIds: [23n, 31n],
      publishers: ['0x294cC3E9A1e34A4F2BAeAeb420290D0313Cf70ee', '0x294cC3E9A1e34A4F2BAeAeb420290D0313Cf70ee'],
    });

    fs.writeFileSync(file, JSON.stringify({ contextGraphIds: ['23'], publishers: [] }));
    expect(() => loadExtraPublishers(file)).to.throw('equal length');
    fs.writeFileSync(file, JSON.stringify({ contextGraphIds: ['23'], publishers: ['not-an-address'] }));
    expect(() => loadExtraPublishers(file)).to.throw();
  });
});
