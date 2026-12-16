// scripts/rfc27-mainnet-fork-checks.sh, the reads that decide the mainnet
// deploy rehearsal: its list of the contracts that cache ParametersStorage, and
// what it does when one of them is missing or does not answer. The script runs
// against a stand-in for cast, which answers as a fork after a good deploy
// unless a test breaks one contract.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { expect } from 'chai';

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/rfc27-mainnet-fork-checks.sh');

/** The contracts whose source caches ParametersStorage's address and exposes it as parametersStorage(). */
function cachedReaders(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['archive', 'mocks', 'artifacts'].includes(entry.name)) walk(full);
      } else if (entry.name.endsWith('.sol')) {
        const source = fs.readFileSync(full, 'utf8');
        const name = /^contract (\w+)/m.exec(source)?.[1];
        if (name && /\bParametersStorage public parametersStorage\b/.test(source)) found.push(name);
      }
    }
  };
  walk(path.join(ROOT, 'contracts'));
  return found.sort();
}

/** The script's READERS. */
function scriptReaders(): string[] {
  const list = /^READERS="([^"]+)"/m.exec(fs.readFileSync(SCRIPT, 'utf8'))?.[1];
  if (!list) throw new Error(`${SCRIPT} sets no READERS`);
  return list.split(/\s+/).filter(Boolean).sort();
}

const OLD_PS = '0x00000000000000000000000000000000000000a1';

// A local anvil fork of Base mainnet after a deploy that replaced ParametersStorage, as far as the script reads it.
// Each contract the Hub names sits at an address made from its name. FAKE_MISSING names a contract the Hub does not
// know; FAKE_GETTER_FAILS one whose parametersStorage() reverts; FAKE_STALE one that still caches the old
// ParametersStorage.
const FAKE_CAST = `#!/usr/bin/env bash
addr_of() { printf '0x%040x' "$(printf '%s' "$1" | cksum | awk '{print $1}')"; }
cmd=$1; shift
case "$cmd" in
  client) echo anvil/v1.8.1 ;;
  chain-id) echo 8453 ;;
  block-number) echo 100 ;;
  rpc) echo '{"forkConfig":{"forkBlockNumber":100}}' ;;
  call)
    to=$1; sig=$2; arg=\${3:-}
    case "$sig" in
      'getContractAddress(string)(address)')
        if [ "$arg" = "\${FAKE_MISSING:-}" ]; then echo 'Error: ContractDoesNotExist' >&2; exit 1; fi
        addr_of "$arg" ;;
      'isContract(address)(bool)') echo false ;;
      'parametersStorage()(address)')
        if [ -n "\${FAKE_GETTER_FAILS:-}" ] && [ "$to" = "$(addr_of "$FAKE_GETTER_FAILS")" ]; then echo 'Error: execution reverted' >&2; exit 1; fi
        if [ -n "\${FAKE_STALE:-}" ] && [ "$to" = "$(addr_of "$FAKE_STALE")" ]; then echo ${OLD_PS}; else addr_of ParametersStorage; fi ;;
      'protocolTreasury()(address)') echo 0x0000000000000000000000000000000000000000 ;;
      'version()(string)') echo '"1.0.0"' ;;
      'getCurrentEpoch()(uint256)'|'activationEpoch()(uint40)') echo 24 ;;
      'paused()(bool)') echo false ;;
      'batchState()(uint40,bool,uint8,uint16)') printf '24\\nfalse\\n32\\n256\\n' ;;
      'maxBudgetsPerSubscription()(uint8)') echo 16 ;;
      'effectiveBaseServiceCap()(uint96)') echo 0 ;;
      *'()(uint256)')
        case "\${sig%%(*}" in
          lambdaBps) echo 5000 ;; maxItemsPerBatch) echo 256 ;; maxGroupsPerBatch) echo 32 ;;
          maxBudgetsPerSubscription) echo 16 ;; baseServiceCapPerWindow) echo 0 ;; subscriptionLeadEpochs) echo 1 ;;
          minimumRequiredSignatures) echo 2 ;; *) echo 7 ;;
        esac ;;
      *) echo "unexpected call $*" >&2; exit 1 ;;
    esac ;;
  *) echo "unexpected cast $cmd $*" >&2; exit 1 ;;
esac
`;

describe('@unit the mainnet-fork checks script', () => {
  it('requires every contract that caches ParametersStorage, the wallet included', () => {
    expect(scriptReaders()).to.deep.equal(cachedReaders());
    expect(scriptReaders()).to.include('ServiceSubscriptionsWallet');
  });

  describe('run against a stand-in for cast', () => {
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rfc27-checks-'));
      fs.mkdirSync(path.join(dir, 'bin'));
      fs.writeFileSync(path.join(dir, 'bin', 'cast'), FAKE_CAST, { mode: 0o755 });
      fs.mkdirSync(path.join(dir, 'deployments'));
      const tracked = (a: string) => ({ evmAddress: a });
      fs.writeFileSync(
        path.join(dir, 'deployments', 'base_mainnet_contracts.json'),
        JSON.stringify({
          contracts: {
            Hub: tracked('0x00000000000000000000000000000000000000c0'),
            ParametersStorage: tracked(OLD_PS),
            PublishingConviction: tracked('0x00000000000000000000000000000000000000a2'),
            StakingV10: tracked('0x00000000000000000000000000000000000000a3'),
            StakingKPI: tracked('0x00000000000000000000000000000000000000a4'),
          },
        }),
      );
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    /** Runs the checks with these breaks; returns the exit status and what the script printed. */
    function run(breaks: { FAKE_MISSING?: string; FAKE_GETTER_FAILS?: string; FAKE_STALE?: string } = {}) {
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}`, ANVIL_PORT: '8545', ...breaks };
      delete env.EXTRA_READERS;
      delete env.EXPECT_VERSIONS;
      const r = spawnSync('bash', [SCRIPT, 'base_mainnet'], { cwd: dir, encoding: 'utf8', timeout: 120_000, env });
      return { status: r.status, out: r.stdout, err: r.stderr };
    }

    /** The address the stand-in gives a contract the Hub names. */
    function addressOf(name: string): string {
      const r = spawnSync('bash', ['-c', `printf '0x%040x' "$(printf '%s' "$1" | cksum | awk '{print $1}')"`, 'addr_of', name], { encoding: 'utf8' });
      return r.stdout;
    }

    it('passes a good deploy, the wallet among the readers', () => {
      const r = run();
      expect(r.status, `${r.out}\n${r.err}`).to.equal(0);
      expect(r.out).to.include(`✓ ServiceSubscriptionsWallet.parametersStorage(): ${addressOf('ParametersStorage')}`);
      expect(r.out).to.match(/== summary: \d+ passed, 0 failed$/m);
    });

    it('fails when the Hub names no ServiceSubscriptionsWallet', () => {
      const r = run({ FAKE_MISSING: 'ServiceSubscriptionsWallet' });
      expect(r.status).to.equal(1);
      expect(r.out).to.include('✗ ServiceSubscriptionsWallet: the Hub names no such contract');
      expect(r.out).to.match(/== summary: \d+ passed, 1 failed$/m);
    });

    it("fails when the wallet's parametersStorage() does not answer", () => {
      const r = run({ FAKE_GETTER_FAILS: 'ServiceSubscriptionsWallet' });
      expect(r.status).to.equal(1);
      expect(r.out).to.include(`✗ ServiceSubscriptionsWallet (${addressOf('ServiceSubscriptionsWallet')}): parametersStorage() does not answer`);
      expect(r.out).to.match(/== summary: \d+ passed, 1 failed$/m);
    });

    it('fails when the wallet still caches the old ParametersStorage', () => {
      const r = run({ FAKE_STALE: 'ServiceSubscriptionsWallet' });
      expect(r.status).to.equal(1);
      expect(r.out).to.include(`✗ ServiceSubscriptionsWallet.parametersStorage(): ${OLD_PS}, want ${addressOf('ParametersStorage')}`);
    });
  });
});
