import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { detectCli, LOCAL_CLI } from '../lib/cli-discovery.mjs';

const cliPackage = new URL('../../../../packages/cli/', import.meta.url);

// Stands in for spawnSync: only the listed commands answer `epcis --help`.
function probeFor(...working) {
  const calls = [];
  const probe = (cmd, args) => {
    calls.push([cmd, ...args]);
    return { status: working.includes(cmd) ? 0 : 1 };
  };
  return { calls, probe };
}

test("the local CLI path is the CLI package's bin in this repository", () => {
  const { bin } = JSON.parse(readFileSync(new URL('package.json', cliPackage), 'utf8'));
  assert.equal(LOCAL_CLI, fileURLToPath(new URL(bin.dkg, cliPackage)));
});

test('a usable local CLI wins over the dkg on PATH', () => {
  const { calls, probe } = probeFor('node', 'dkg');
  assert.deepEqual(detectCli({ probe, exists: () => true }).baseArgs, [LOCAL_CLI]);
  assert.deepEqual(calls, [['node', LOCAL_CLI, 'epcis', '--help']]);
});

test('the dkg on PATH is used when the local build is missing or broken', () => {
  for (const built of [false, true]) {
    const { probe } = probeFor('dkg');
    assert.equal(detectCli({ probe, exists: () => built }).cmd, 'dkg', `built: ${built}`);
  }
});

test('no usable CLI is reported', () => {
  const { probe } = probeFor();
  assert.throws(() => detectCli({ probe, exists: () => true }), /No CLI with `epcis` subcommand/);
});
