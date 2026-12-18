// The guards of the OT-RFC-27 mainnet deploy rehearsal: what admits a chain
// to the scripts that send transactions, and the gas limit the Hub owner's
// transactions go out with. None of this needs a chain: each guard gets the
// answers a node would give, and the shell script runs against a stand-in for
// cast.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { expect } from 'chai';
import type { HardhatRuntimeEnvironment } from 'hardhat/types';

import { assertLocalAnvilFork, forkUrlFor } from '../scripts/rfc27/mainnet-fork-guard';
import { guardNetwork } from '../scripts/rfc27/network';
import { Redactor } from '../scripts/rfc27/report';

const LOCAL = 'http://127.0.0.1:8545';
const FORKED = { forkConfig: { forkBlockNumber: 123 } };

/** A network whose node gives these answers, and the requests it was sent. */
function node(o: { name?: string; url?: string; chainId: string; client?: string; nodeInfo?: unknown }) {
  const requests: string[] = [];
  const nodeInfo = 'nodeInfo' in o ? o.nodeInfo : FORKED;
  const hre = {
    network: {
      name: o.name ?? 'base_mainnet',
      config: { url: o.url ?? LOCAL },
      provider: {
        send: async (method: string) => {
          requests.push(method);
          if (method === 'eth_chainId') return o.chainId;
          if (method === 'web3_clientVersion') return o.client ?? 'anvil/v1.8.1';
          if (method === 'anvil_nodeInfo') {
            if (nodeInfo instanceof Error) throw nodeInfo;
            return nodeInfo;
          }
          throw new Error(`unexpected request ${method}`);
        },
      },
    },
  };
  return { hre: hre as unknown as HardhatRuntimeEnvironment, requests };
}

/** The error a promise rejects with, or undefined when it resolves. */
async function refusal(p: Promise<unknown>): Promise<Error | undefined> {
  let thrown: Error | undefined;
  await p.catch((e: unknown) => {
    thrown = e instanceof Error ? e : new Error(String(e));
  });
  return thrown;
}

describe('@unit the OT-RFC-27 mainnet-fork rehearsal guards', () => {
  describe('guardNetwork, given a mainnet chain id', () => {
    let optIn: string | undefined;
    beforeEach(() => {
      optIn = process.env.RFC27_FORK_OF_MAINNET;
      delete process.env.RFC27_FORK_OF_MAINNET;
    });
    afterEach(() => {
      if (optIn === undefined) delete process.env.RFC27_FORK_OF_MAINNET;
      else process.env.RFC27_FORK_OF_MAINNET = optIn;
    });

    for (const [chainId, name] of [
      ['0x2105', 'Base mainnet'],
      ['0x64', 'Gnosis mainnet'],
    ] as const) {
      it(`admits a local anvil fork of ${name} with RFC27_FORK_OF_MAINNET=1`, async () => {
        process.env.RFC27_FORK_OF_MAINNET = '1';
        const net = await guardNetwork(node({ chainId }).hre, new Redactor());
        expect(net).to.deep.include({ chainId: BigInt(chainId), local: true, forkBlock: 123n, name: `local anvil fork of ${name} at block 123` });
      });

      it(`refuses a local anvil fork of ${name} without the opt-in`, async () => {
        const e = await refusal(guardNetwork(node({ chainId }).hre, new Redactor()));
        expect(e?.message).to.equal(`refusing to run: chain id ${BigInt(chainId)} is ${name}; this script runs on Base Sepolia only`);
      });
    }

    it('admits nothing with an opt-in other than 1', async () => {
      process.env.RFC27_FORK_OF_MAINNET = 'true';
      const e = await refusal(guardNetwork(node({ chainId: '0x2105' }).hre, new Redactor()));
      expect(e?.message).to.match(/is Base mainnet; this script runs on Base Sepolia only$/);
    });

    const refused: { what: string; at: Parameters<typeof node>[0]; says: RegExp }[] = [
      {
        what: 'a real Base mainnet endpoint',
        at: { chainId: '0x2105', url: 'https://mainnet.base.org', client: 'Geth/v1.101503.4' },
        says: /chain id 8453 is Base mainnet, and Geth\/v1\.101503\.4 is not a local anvil fork of it/,
      },
      {
        what: 'an anvil fork on another host',
        at: { chainId: '0x2105', url: 'http://10.1.2.3:8545' },
        says: /anvil answers on 10\.1\.2\.3, not on 127\.0\.0\.1/,
      },
      {
        what: 'a local anvil that is no fork',
        at: { chainId: '0x64', nodeInfo: { forkConfig: {} } },
        says: /the anvil on 127\.0\.0\.1 is not a fork of Gnosis mainnet/,
      },
      {
        what: 'a local anvil without anvil_nodeInfo',
        at: { chainId: '0x64', nodeInfo: new Error('method not found') },
        says: /the anvil on 127\.0\.0\.1 is not a fork of Gnosis mainnet/,
      },
      {
        what: 'a local anvil fork of Ethereum mainnet',
        at: { chainId: '0x1' },
        says: /chain id 1 is Ethereum mainnet; this script runs on Base Sepolia only/,
      },
      {
        what: 'a local anvil fork of NeuroWeb mainnet',
        at: { chainId: '0x7fb' },
        says: /chain id 2043 is NeuroWeb mainnet; this script runs on Base Sepolia only/,
      },
    ];
    for (const { what, at, says } of refused) {
      it(`refuses ${what}, with the opt-in`, async () => {
        process.env.RFC27_FORK_OF_MAINNET = '1';
        const e = await refusal(guardNetwork(node(at).hre, new Redactor()));
        expect(e?.message).to.match(says);
      });
    }
  });

  describe("the mainnet fork config's guard", () => {
    for (const [name, chainId] of [
      ['base_mainnet', '0x2105'],
      ['gnosis_mainnet', '0x64'],
    ] as const) {
      it(`admits the local anvil fork of ${name}`, async () => {
        const { hre, requests } = node({ name, chainId });
        expect(await refusal(assertLocalAnvilFork(hre, LOCAL))).to.equal(undefined);
        expect(requests).to.deep.equal(['web3_clientVersion', 'anvil_nodeInfo', 'eth_chainId']);
      });
    }

    it('refuses a network it does not fork, before any request', async () => {
      const { hre, requests } = node({ name: 'base_sepolia_v10', chainId: '0x14a34' });
      const e = await refusal(assertLocalAnvilFork(hre, LOCAL));
      expect(e?.message).to.equal('refusing to run: network base_sepolia_v10 is not one of base_mainnet, gnosis_mainnet');
      expect(requests).to.deep.equal([]);
    });

    it("refuses a URL other than the local fork's, before any request", async () => {
      const { hre, requests } = node({ url: 'https://mainnet.base.org', chainId: '0x2105' });
      const e = await refusal(assertLocalAnvilFork(hre, LOCAL));
      expect(e?.message).to.equal(`refusing to run: network base_mainnet is https://mainnet.base.org, not the local fork ${LOCAL}`);
      expect(requests).to.deep.equal([]);
    });

    const refused: { what: string; at: Parameters<typeof node>[0]; says: string }[] = [
      { what: 'a node that is not anvil', at: { chainId: '0x2105', client: 'Geth/v1.101503.4' }, says: `refusing to run: ${LOCAL} answers as Geth/v1.101503.4, not anvil` },
      { what: 'an anvil that is no fork', at: { chainId: '0x2105', nodeInfo: {} }, says: `refusing to run: the anvil on ${LOCAL} is not a fork` },
      { what: 'an anvil without anvil_nodeInfo', at: { chainId: '0x2105', nodeInfo: new Error('method not found') }, says: `refusing to run: the anvil on ${LOCAL} is not a fork` },
      { what: 'a fork of another chain', at: { name: 'gnosis_mainnet', chainId: '0x2105' }, says: "refusing to run: chain id 8453 is not gnosis_mainnet's 100" },
    ];
    for (const { what, at, says } of refused) {
      it(`refuses ${what}`, async () => {
        const e = await refusal(assertLocalAnvilFork(node(at).hre, LOCAL));
        expect(e?.message).to.equal(says);
      });
    }

    it('takes the port from ANVIL_PORT, always on 127.0.0.1, and refuses one that is not a TCP port', () => {
      expect(forkUrlFor(undefined)).to.equal('http://127.0.0.1:8545');
      expect(forkUrlFor('18545')).to.equal('http://127.0.0.1:18545');
      for (const bad of ['', 'abc', '0', '65536', '85.45']) {
        expect(() => forkUrlFor(bad), bad).to.throw(`ANVIL_PORT must be a TCP port, got ${bad}`);
      }
    });
  });

  describe('rfc27-mainnet-fork-hub.sh, the gas limit of what it sends', () => {
    const SCRIPT = path.resolve(__dirname, '../scripts/rfc27-mainnet-fork-hub.sh');
    const HUB = '0x00000000000000000000000000000000000000cc';
    // A stand-in for cast: a local anvil fork of Base mainnet, whose estimate and block gas limit the test sets. Every
    // send's gas limit is appended to $FAKE_CAST_DIR/sends; the activation's send makes activationEpoch() read 24.
    const FAKE_CAST = `#!/usr/bin/env bash
cmd=$1; shift
case "$cmd" in
  client) echo anvil/v1.8.1 ;;
  chain-id) echo 8453 ;;
  rpc) case "$1" in anvil_nodeInfo) echo '{"forkConfig":{"forkBlockNumber":123}}' ;; *) echo null ;; esac ;;
  call)
    case "$2" in
      'owner()(address)') echo 0x00000000000000000000000000000000000000aa ;;
      'getContractAddress(string)(address)') echo 0x00000000000000000000000000000000000000bb ;;
      'protocolTreasury()(address)') echo 0x0000000000000000000000000000000000000000 ;;
      'getCurrentEpoch()(uint256)') echo '24 [2.4e1]' ;;
      'activationEpoch()(uint40)') if [ -f "$FAKE_CAST_DIR/activated" ]; then echo 24; else echo 0; fi ;;
      --data) echo 0x ;;
      *) echo "unexpected call $*" >&2; exit 1 ;;
    esac ;;
  calldata) case "$1" in 'forwardCall(address,bytes)') echo 0xf0f0 ;; *) echo 0xa0a0 ;; esac ;;
  estimate) echo "$FAKE_ESTIMATE" ;;
  block) echo "$FAKE_BLOCK_GAS_LIMIT" ;;
  send)
    limit=; data=
    while [ $# -gt 0 ]; do
      case "$1" in --gas-limit) limit=$2; shift ;; --data) data=$2; shift ;; esac
      shift
    done
    echo "$limit" >> "$FAKE_CAST_DIR/sends"
    if [ "$data" = 0xf0f0 ]; then touch "$FAKE_CAST_DIR/activated"; fi
    echo '{"status":"0x1","gasUsed":"0x5208"}' ;;
  *) echo "unexpected cast $cmd $*" >&2; exit 1 ;;
esac
`;
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rfc27-hub-'));
      fs.mkdirSync(path.join(dir, 'bin'));
      fs.writeFileSync(path.join(dir, 'bin', 'cast'), FAKE_CAST, { mode: 0o755 });
      fs.mkdirSync(path.join(dir, 'deployments'));
      fs.writeFileSync(path.join(dir, 'deployments', 'base_mainnet_contracts.json'), JSON.stringify({ contracts: { Hub: { evmAddress: HUB } } }));
      fs.writeFileSync(path.join(dir, 'deploy.log'), `[Hub] Hub owner transaction (JSON): ${JSON.stringify({ to: HUB, data: '0x1234' })}\n`);
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    /** Runs the script over the stand-in; returns its exit status, its errors and the gas limits it sent. */
    function run(estimate: number, blockGasLimit: number) {
      const r = spawnSync('bash', [SCRIPT, 'base_mainnet', path.join(dir, 'deploy.log')], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}`,
          ANVIL_PORT: '8545',
          FAKE_CAST_DIR: dir,
          FAKE_ESTIMATE: String(estimate),
          FAKE_BLOCK_GAS_LIMIT: String(blockGasLimit),
        },
      });
      const file = path.join(dir, 'sends');
      const sends = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(Number) : [];
      return { status: r.status, stderr: r.stderr, sends };
    }

    it('sends an estimate of 14,000,000 at 16,777,215, under 2^24, not at the padded 17,550,000', () => {
      const r = run(14_000_000, 30_000_000);
      expect(r.status, r.stderr).to.equal(0);
      expect(r.sends).to.deep.equal([16_777_215, 16_777_215]);
    });

    it("keeps the limit within the block's gas limit", () => {
      const r = run(14_000_000, 15_000_000);
      expect(r.status, r.stderr).to.equal(0);
      expect(r.sends).to.deep.equal([15_000_000, 15_000_000]);
    });

    it('pads a small estimate by a quarter and 50,000', () => {
      const r = run(1_000_000, 30_000_000);
      expect(r.status, r.stderr).to.equal(0);
      expect(r.sends).to.deep.equal([1_300_000, 1_300_000]);
    });

    for (const { estimate, blockGasLimit, says } of [
      { estimate: 16_777_216, blockGasLimit: 30_000_000, says: 'estimate 16777216 is not under 2^24' },
      { estimate: 15_500_000, blockGasLimit: 15_000_000, says: 'estimate 15500000 is above the block gas limit 15000000' },
    ]) {
      it(`sends nothing with an estimate of ${estimate} and a block gas limit of ${blockGasLimit}`, () => {
        const r = run(estimate, blockGasLimit);
        expect(r.status).to.equal(1);
        expect(r.sends).to.deep.equal([]);
        expect(r.stderr).to.include(`✗ Hub.setAndReinitializeContracts (998): ${says}`);
      });
    }
  });
});
