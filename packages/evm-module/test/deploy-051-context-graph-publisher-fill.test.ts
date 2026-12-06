// Unit test for the OT-RFC-76 part of deploy/active/051_deploy_context_graphs.ts:
// on a network that registers contracts through the 998 Hub batch, a NEW
// ContextGraphs facade must queue the one-time fill of the existing graphs'
// publisher lists, and its close, into that same Hub transaction. Exercised
// against a mocked HRE: no chain, no real deploy.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { expect } from 'chai';
import { Interface, MaxUint256 } from 'ethers';

import deployFn from '../deploy/active/051_deploy_context_graphs';
import { existingGraphFillCalls, loadExtraPublishers } from '../utils/context-graph-publisher-fill';

const ABI = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'abi', 'ContextGraphs.json'), 'utf-8'));
const iface = new Interface(ABI);

function buildMockHre(opts: { environment: string; alreadyDeployed: boolean; networkName?: string }) {
  const deployed: string[] = [];
  const setParametersEncodedData: { contractName: string; encodedData: string[] }[] = [];
  const hre = {
    network: { name: opts.networkName ?? 'base_mainnet', config: { environment: opts.environment } },
    helpers: {
      isDeployed: (name: string) => name === 'ContextGraphs' && opts.alreadyDeployed,
      deploy: async ({ newContractName }: { newContractName: string }) => {
        deployed.push(newContractName);
      },
      getAbi: () => ABI,
      setParametersEncodedData,
    },
  };
  return { hre, deployed, setParametersEncodedData };
}

const decode = (data: string) => iface.parseTransaction({ data })!;

describe('@unit deploy/051 — OT-RFC-76 existing-graph fill in the Hub batch', () => {
  it('queues fill(1, max) then close for a new facade on a live network', async () => {
    const { hre, deployed, setParametersEncodedData } = buildMockHre({ environment: 'mainnet', alreadyDeployed: false });
    await deployFn(hre as never);

    expect(deployed).to.deep.equal(['ContextGraphs']);
    expect(setParametersEncodedData).to.have.length(1);
    expect(setParametersEncodedData[0].contractName).to.equal('ContextGraphs');
    const calls = setParametersEncodedData[0].encodedData.map(decode);
    expect(calls.map((c) => c.name)).to.deep.equal(['fillExistingGraphPublishers', 'closeExistingGraphFill']);
    expect(calls[0].args[0]).to.equal(1n);
    expect(calls[0].args[1]).to.equal(MaxUint256);
  });

  it('queues nothing when the facade is already deployed (no swap)', async () => {
    const { hre, setParametersEncodedData } = buildMockHre({ environment: 'testnet', alreadyDeployed: true });
    await deployFn(hre as never);
    expect(setParametersEncodedData).to.have.length(0);
  });

  it('queues nothing on development networks, which keep the fill open for tests', async () => {
    const { hre, setParametersEncodedData } = buildMockHre({ environment: 'development', alreadyDeployed: false });
    await deployFn(hre as never);
    expect(setParametersEncodedData).to.have.length(0);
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
