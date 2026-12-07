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

import { checkPrivateInventory, parseSharedAssets } from '../../devnet-private-inventory-check.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const RFC64 = join(REPO, 'packages/agent/dist/rfc64');
const HELPER = join(REPO, 'scripts/devnet-private-inventory-check.mjs');
const SUITE = join(REPO, 'scripts/devnet-test-private-inventory-growth.sh');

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

/** The suite's record of its shares: "<name> <share operation>". */
const SHARED = [1, 2, 3, 4, 5].map(n => `${row(n).assertionCoordinate} ${row(n).shareOperationId}`);
const HOLDS_ALL = /the signed inventory holds all 5 shared assets, 5 matched by share operation \(head version \d+\)/;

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

/** The check on `db`, as the suite runs it after its own shares. */
function check(db, { agent = wallet.address, shared = SHARED } = {}) {
  return checkPrivateInventory({ database: db, contextGraphId: CG, agent, shared: parseSharedAssets(shared) });
}

/** The helper's command line, with the node flags the suite runs it with. */
function commandLine(...args) {
  return spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings=ExperimentalWarning', HELPER, ...args],
    { encoding: 'utf8' });
}

const fileDigest = file => createHash('sha256').update(readFileSync(file)).digest('hex');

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

test('the inventory check accepts the paged inventory a node signed, and leaves the database as it was', async t => {
  const db = await pagedHome(t);
  const before = fileDigest(db);
  assert.match(await check(db), HOLDS_ALL);
  // A share that answered no operation is matched by its row alone.
  const unnamed = SHARED.map((line, i) => (i === 0 ? 'growth-asset-1 -' : line));
  assert.match(await check(db, { shared: unnamed }), /holds all 5 shared assets, 4 matched by share operation/);
  assert.equal(fileDigest(db), before, 'the check only reads the inventory database');
});

test('the inventory check refuses a head whose signature no longer matches, another author, a missing row and another share operation', async t => {
  const db = await pagedHome(t);
  const forged = withHead(t, db, head => {
    const at = 10;
    return { ...head, signature: `${head.signature.slice(0, at)}${head.signature[at] === 'a' ? 'b' : 'a'}${head.signature.slice(at + 1)}` };
  });
  for (const [refused, reason] of [
    [() => check(forged), /signature|issuer|recover/i],
    [() => check(db, { agent: new Wallet(`0x${'32'.repeat(32)}`).address }), /not to the node agent/],
    [() => check(db, { shared: [...SHARED, 'growth-asset-6 growth-share-6'] }), /counts 5 rows, expected 6/],
    [() => check(db, { shared: SHARED.map(line => line.replace('growth-share-3', 'another-share')) }), /names share operation growth-share-3/],
  ]) {
    await assert.rejects(refused, reason);
  }
});

test('the command line prints the summary and exits 0, or prints the reason and exits 1', async t => {
  const db = await pagedHome(t);
  const accepted = commandLine(db, CG, wallet.address, ...SHARED);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, HOLDS_ALL);
  assert.doesNotMatch(accepted.stderr, /\[private-inventory\]/);

  const refused = commandLine(db, CG, wallet.address, ...SHARED, 'growth-asset-6 growth-share-6');
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /\[private-inventory\] the signed head counts 5 rows, expected 6/);

  for (const [args, reason] of [
    [[db, CG], /\[private-inventory\] usage: /],
    [[db, CG, wallet.address, 'growth-asset-1'], /\[private-inventory\] not a shared asset and its share operation: growth-asset-1/],
  ]) {
    const misused = commandLine(...args);
    assert.equal(misused.status, 1);
    assert.match(misused.stderr, reason);
  }
});

test('shared assets are "<name> <share operation>" lines', () => {
  assert.deepEqual(parseSharedAssets(['growth-asset-1 growth-share-1', '', 'growth-asset-2 -']), [
    { name: 'growth-asset-1', operation: 'growth-share-1' },
    { name: 'growth-asset-2', operation: '-' },
  ]);
  for (const line of ['growth-asset-1', 'growth-asset-1 growth-share-1 extra', ' growth-asset-1 growth-share-1']) {
    assert.throws(() => parseSharedAssets([line]), /not a shared asset and its share operation/);
  }
});

test('the suite runs this check on the node inventory database, with every asset it shared', () => {
  const suite = readFileSync(SUITE, 'utf8');
  assert.match(suite, /scripts\/devnet-private-inventory-check\.mjs"\s+"\$INVENTORY_DB"\s+"\$CG_ID"\s+"\$agent"\s+"\$\{SHARED\[@\]\}"/);
  // The suite records each share the way the check reads it.
  assert.match(suite, /SHARED\+=\("\$name \$\{operation:--\}"\)/);
});
