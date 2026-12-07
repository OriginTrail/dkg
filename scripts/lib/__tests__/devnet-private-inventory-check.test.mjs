import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const RFC64 = join(REPO, 'packages/agent/dist/rfc64');
const source = readFileSync(join(REPO, 'scripts/devnet-test-private-inventory-growth.sh'), 'utf8');
const inventoryCheck = source.match(/^inventory_check\(\) \{\n[\s\S]*?^\}/m)?.[0];
assert.ok(inventoryCheck, 'execute the suite inventory check itself');

const { Wallet } = createRequire(join(REPO, 'packages/agent/package.json'))('ethers');
const wallet = new Wallet(`0x${'31'.repeat(32)}`);
const AUTHOR = wallet.address.toLowerCase();
const CG = 'private-inventory-check-fixture';
const THRESHOLD = 'DKG_RFC64_PAGED_INVENTORY_FROM_BYTES';
const SCOPE = Object.freeze({
  networkId: 'otp:20430', contextGraphId: CG, governanceChainId: '20430',
  governanceContractAddress: '0x2222222222222222222222222222222222222222', ownershipTransitionDigest: null,
  subGraphName: null, authorAddress: AUTHOR, era: '0',
});

function row(n) {
  const hex = label => createHash('sha256').update(`${label}\0${n}`).digest('hex');
  return Object.freeze({
    assertionCoordinate: `growth-asset-${n}`, assertionVersion: '1', kaUal: `did:dkg:otp:20430/${AUTHOR}/${100 + n}`,
    shareOperationId: `growth-share-${n}`, projectionDigest: `0x${hex('projection')}`, publicTripleCount: '17',
    privateTripleCount: '4', sealDigest: `0x${hex('seal')}`, sharedAt: '1700000000000', expiresAt: null,
  });
}

const SHARED = [1, 2, 3, 4, 5].map(n => `${row(n).assertionCoordinate} ${row(n).shareOperationId}`);

async function agentModule(path) {
  const file = join(RFC64, path);
  assert.ok(existsSync(file), 'packages/agent must be built before running script smoke tests');
  return import(pathToFileURL(file).href);
}

/**
 * A node home whose inventory the node moved to pages, as on a devnet: three
 * flat shares, then two past a 1-byte threshold, built by the agent package.
 */
async function pagedHome(t) {
  await Promise.all(['paged-inventory.js', 'paged-inventory-head.js'].map(module => agentModule(`inventory-v1/${module}`)));
  const { openInventoryV1 } = await agentModule('inventory-v1/index.js');
  const { maintainLaneSwmInventoryV1 } = await agentModule('swm-inventory-lane-writer-v1.js');
  const { resolveRfc64InventoryDatabasePathV1 } = await agentModule('persistence-layout-v1.js');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dkg-private-inventory-check-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = await openInventoryV1(home);
  const signer = { issuer: AUTHOR, signDigest: digest => wallet.signMessage(digest) };
  const lane = { kind: 'private', policySourceKind: 'finalized-chain' };
  const before = process.env[THRESHOLD];
  try {
    for (const n of [1, 2, 3, 4, 5]) {
      if (n === 4) process.env[THRESHOLD] = '1';
      const result = await maintainLaneSwmInventoryV1(store, lane, { scope: SCOPE, row: row(n), issuedAt: '1700000000200', signer });
      assert.equal(result.status, 'applied');
    }
  } finally {
    if (before === undefined) delete process.env[THRESHOLD];
    else process.env[THRESHOLD] = before;
    store.close();
  }
  return resolveRfc64InventoryDatabasePathV1(home);
}

/** Runs the suite's inventory_check, read-only, against `db`, as the suite's own shares would have left it. */
function check(db, { agent = wallet.address, shared = SHARED } = {}) {
  return spawnSync('bash', ['-c', `
    set -euo pipefail
    say() { echo "[private-inventory] $*"; }
    fail() { echo "[private-inventory] FAIL: $*" >&2; exit 1; }
    SQLITE=(node --experimental-sqlite --no-warnings=ExperimentalWarning)
    INVENTORY_DB="$1"; CG_ID="$2"; agent="$3"; INVENTORY_MODULES="$4"; shift 4
    SHARED=("$@")
    ${inventoryCheck}
    inventory_check
  `, 'bash', db, CG, agent, join(RFC64, 'inventory-v1'), ...shared], { encoding: 'utf8' });
}

/** A copy of `db` whose stored head was changed by `edit`. */
function withHead(t, db, edit) {
  const directory = mkdtempSync(join(tmpdir(), 'dkg-private-inventory-edit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const copy = join(directory, 'inventory.sqlite3');
  copyFileSync(db, copy);
  const database = new DatabaseSync(copy);
  try {
    const { namespace, head_json: text } = database.prepare('SELECT namespace, head_json FROM rfc64_swm_paged_heads').get();
    database.prepare('UPDATE rfc64_swm_paged_heads SET head_json=? WHERE namespace=?').run(JSON.stringify(edit(JSON.parse(text))), namespace);
  } finally {
    database.close();
  }
  return copy;
}

test('the suite inventory check accepts the paged inventory a node signed', async t => {
  const db = await pagedHome(t);
  const run = check(db);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /the signed inventory holds all 5 shared assets, 5 matched by share operation \(head version \d+\)/);
});

test('the suite inventory check refuses a head whose signature no longer matches, another author and a missing row', async t => {
  const db = await pagedHome(t);
  const forged = withHead(t, db, head => {
    const at = 10;
    return { ...head, signature: `${head.signature.slice(0, at)}${head.signature[at] === 'a' ? 'b' : 'a'}${head.signature.slice(at + 1)}` };
  });
  for (const [run, reason] of [
    [check(forged), /signature|issuer|recover/i],
    [check(db, { agent: new Wallet(`0x${'32'.repeat(32)}`).address }), /not to the node agent/],
    [check(db, { shared: [...SHARED, 'growth-asset-6 growth-share-6'] }), /counts 5 rows, expected 6/],
    [check(db, { shared: SHARED.map(line => line.replace('growth-share-3', 'another-share')) }), /names share operation growth-share-3/],
  ]) {
    assert.notEqual(run.status, 0, run.stdout);
    assert.match(run.stderr, /FAIL: the paged inventory does not hold the shared assets/);
    assert.match(run.stderr, reason);
    assert.doesNotMatch(run.stdout, /holds all/);
  }
});
