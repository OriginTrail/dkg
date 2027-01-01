import { readSlotRelease } from '../src/update/rollback-target.js';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INVENTORY_V1_DOWNGRADE_V7_TO_V6_SQL, INVENTORY_V1_USER_VERSION, openInventoryV1 } from '@origintrail-official/dkg-agent/dist/rfc64/inventory-v1/index.js';
import { OxigraphStore } from '@origintrail-official/dkg-storage';

const wiring = vi.hoisted(() => ({
  root: '',
  role: 'core' as 'core' | 'edge',
  active: 'a' as 'a' | 'b' | null,
  built: true,
  store: undefined as Record<string, unknown> | undefined,
  install: 'updated' as string,
  stops: true,
  current: '10.0.26',
  calls: [] as string[],
}));

function leaseState(): string {
  if (!existsSync(join(wiring.root, 'rfc64-sync'))) return 'no inventory';
  const lease = new DatabaseSync(join(wiring.root, 'rfc64-sync', 'inventory-v1.lease.sqlite3'));
  try {
    lease.exec('PRAGMA busy_timeout = 0');
    lease.exec('BEGIN EXCLUSIVE');
    lease.exec('ROLLBACK');
    return 'lease free';
  } catch {
    return 'lease held';
  } finally {
    lease.close();
  }
}

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return {
    ...actual,
    loadConfig: async () => ({ nodeRole: wiring.role, ...(wiring.store ? { store: wiring.store } : {}) }),
    activeSlot: async () => wiring.active,
    releasesDir: () => `${wiring.root}/releases`,
    dkgDir: () => wiring.root,
    slotEntryPoint: (slotDir: string) => wiring.built ? actual.slotEntryPoint(slotDir) : null,
    swapSlot: async (target: 'a' | 'b') => { wiring.calls.push(`swap:${target}`, leaseState()); },
  };
});

vi.mock('../src/cli-helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/cli-helpers.js')>();
  return {
    ...actual,
    stopDaemonIfRunning: async () => { wiring.calls.push('stop'); return wiring.stops; },
  };
});

vi.mock('../src/rollback-node-ui.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/rollback-node-ui.js')>();
  return { ...actual, ensureRollbackNodeUiBundle: () => true };
});

vi.mock('../src/daemon.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/daemon.js')>();
  return {
    ...actual,
    getCurrentCliVersion: () => wiring.current,
    performNpmUpdateEdge: async (target: string) => {
      wiring.calls.push(`install:${target}`, leaseState());
      return wiring.install;
    },
  };
});

vi.mock('@origintrail-official/dkg-agent/rfc64/inventory-v1/rollback', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@origintrail-official/dkg-agent/rfc64/inventory-v1/rollback')>();
  return { ...actual, prepareRfc64InventoryForRollbackV1: vi.fn(actual.prepareRfc64InventoryForRollbackV1) };
});

vi.mock('@origintrail-official/dkg-marketplace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@origintrail-official/dkg-marketplace')>();
  return { ...actual, handBackBuyerLedger: vi.fn(actual.handBackBuyerLedger) };
});

import { prepareRfc64InventoryForRollbackV1 } from '@origintrail-official/dkg-agent/rfc64/inventory-v1/rollback';
import { BuyerLedger, handBackBuyerLedger, type HeldReceipt } from '@origintrail-official/dkg-marketplace';
import { registerMaintenanceCommands } from '../src/commands/maintenance.js';
import {
  checkRollbackStores,
  inventoryUserVersionForRelease,
  MARKETPLACE_BUYER_LEDGER_FIRST_RELEASE,
  readsLegacyBuyerJournals,
  readsOnlyLegacyPlacementRepairs,
} from '../src/update/rollback-stores.js';
import { dropReadGraphsForRollback } from '../src/update/rollback-read-graphs.js';

class ProcessExit extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

const output = { log: [] as string[], error: [] as string[] };

function inventoryPath(): string {
  return join(wiring.root, 'rfc64-sync', 'inventory-v1.sqlite3');
}

function inventoryUserVersion(): number {
  return readFileSync(inventoryPath()).readUInt32BE(60);
}

/** A node home whose inventory 10.0.26 created or migrated: schema v6. */
async function writeInventoryV6(): Promise<void> {
  (await openInventoryV1(wiring.root)).close();
  changeInventory(INVENTORY_V1_DOWNGRADE_V7_TO_V6_SQL);
}

function changeInventory(sql: string): void {
  const database = new DatabaseSync(inventoryPath());
  database.exec(sql);
  database.close();
}

const confirmedUal = `did:dkg:otp:20430/0x${'11'.repeat(20)}/7`;

/** A confirmed catalog placement as 10.0.27 keeps it: a version 2 repair row. */
function addConfirmedPlacement(): void {
  changeInventory(
    'INSERT INTO rfc64_finalized_private_placement_repairs_v1 (repair_digest, repair_json) '
      + `VALUES (zeroblob(32), '${JSON.stringify({ version: 2, kaUal: confirmedUal, inventoryScope: null })}')`,
  );
}

function confirmedPlacementCount(): number {
  const database = new DatabaseSync(inventoryPath(), { readOnly: true });
  try {
    return (database.prepare('SELECT repair_json FROM rfc64_finalized_private_placement_repairs_v1').all() as
      Array<{ repair_json: string }>).filter((row) => JSON.parse(row.repair_json).version === 2).length;
  } finally {
    database.close();
  }
}

async function writeTargetSlot(version: string, slot = 'b'): Promise<void> {
  const cli = join(wiring.root, 'releases', slot, 'packages', 'cli');
  await mkdir(join(cli, 'dist'), { recursive: true });
  await writeFile(join(cli, 'dist', 'cli.js'), '');
  await writeFile(join(cli, 'package.json'), JSON.stringify({ version }));
}

async function rollback(...args: string[]): Promise<number | undefined> {
  const program = new Command();
  registerMaintenanceCommands(program);
  try {
    await program.parseAsync(['node', 'dkg', 'rollback', ...args]);
    return undefined;
  } catch (error) {
    if (error instanceof ProcessExit) return error.code;
    throw error;
  }
}

beforeEach(async () => {
  wiring.root = await mkdtemp(join(tmpdir(), 'dkg-rollback-stores-'));
  wiring.role = 'core';
  wiring.active = 'a';
  wiring.built = true;
  wiring.store = undefined;
  wiring.install = 'updated';
  wiring.stops = true;
  wiring.current = '10.0.26';
  wiring.calls.length = 0;
  output.log.length = 0;
  output.error.length = 0;
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ProcessExit(code);
  }) as never);
  vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { output.log.push(parts.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { output.error.push(parts.join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(wiring.root, { recursive: true, force: true });
});

describe('dkg rollback readies the local stores for the target version', () => {
  const marker = () => join(wiring.root, 'rolled-back-npm-version');
  it.each(['10.0.26', '10.0.27'])('records only the departed Core slot, active version %s', async active => {
    await writeTargetSlot(active, 'a');
    await writeTargetSlot('10.0.26');
    expect(await rollback()).toBeUndefined();
    if (active === '10.0.26') expect(existsSync(marker())).toBe(false);
    else expect(await readFile(marker(), 'utf8')).toBe(active);
  });

  it.each(['updated', 'failed'])('records the Edge version only for a successful activation (%s)', async result => {
    wiring.role = 'edge';
    wiring.install = result;
    await writeFile(join(wiring.root, 'previous-version'), '10.0.25');
    expect(await rollback()).toBe(result === 'updated' ? undefined : 1);
    if (result === 'updated') expect(await readFile(marker(), 'utf8')).toBe(wiring.current);
    else expect(existsSync(marker())).toBe(false);
  });

  it('records the departing b slot when the CLI runs from a', async () => {
    wiring.active = 'b';
    await writeTargetSlot('10.0.27', 'b');
    await writeTargetSlot(wiring.current, 'a');
    expect(await rollback()).toBeUndefined();
    expect(wiring.calls).toContain('swap:a');
    expect(await readFile(marker(), 'utf8')).toBe('10.0.27');
  });

  it.each(['core', 'edge'] as const)('keeps an older skip on a same-version %s rollback', async role => {
    wiring.role = role;
    await writeFile(marker(), '10.0.28');
    await writeFile(join(wiring.root, 'previous-version'), wiring.current);
    await writeTargetSlot(wiring.current, 'a');
    await writeTargetSlot(wiring.current, 'b');
    expect(await rollback()).toBeUndefined();
    expect(await readFile(marker(), 'utf8')).toBe('10.0.28');
  });

  it('keeps the marker untouched when Core cannot stop', async () => {
    await writeTargetSlot('10.0.27', 'a');
    await writeTargetSlot('10.0.26');
    wiring.stops = false;
    expect(await rollback()).toBe(1);
    expect(existsSync(marker())).toBe(false);
  });

  it.each([
    ['edge-missing', 'No rollback target recorded'],
    ['edge-empty', 'previous-version is empty'],
    ['slots-uninitialized', 'Blue-green slots not initialized'],
    ['slot-missing', 'Slot b does not exist'],
    ['slot-unbuilt', 'Slot b has no build output'],
  ])('refuses %s before stopping the node or changing stores', async (reason, message) => {
    if (reason.startsWith('edge-')) wiring.role = 'edge';
    if (reason === 'edge-empty') await writeFile(join(wiring.root, 'previous-version'), '  \n');
    if (reason === 'slots-uninitialized') wiring.active = null;
    if (reason === 'slot-unbuilt') {
      await mkdir(join(wiring.root, 'releases', 'b'), { recursive: true });
      wiring.built = false;
    }
    expect(await rollback()).toBe(1);
    expect(output.error.join(' ')).toContain(message);
    expect(wiring.calls).toEqual([]);
    expect(existsSync(inventoryPath())).toBe(false);
  });

  it('refuses a persisted V2 signed inventory before stopping or preparing stores for an old binary', async () => {
    await writeInventoryV6();
    const database = new DatabaseSync(inventoryPath());
    try {
      database.prepare(`INSERT INTO rfc64_swm_author_inventory_heads_v1 VALUES (
        zeroblob(32), randomblob(20), zeroblob(32), zeroblob(8), zeroblob(8), zeroblob(32),
        ?, NULL, 'upsert', 'fixture'
      )`).run(Buffer.from(JSON.stringify({ objectType: 'SwmAuthorInventoryHeadV2' })));
    } finally { database.close(); }
    await writeTargetSlot('10.1.3');
    expect(await rollback()).toBe(1);
    expect(await rollback('--stores-for', '10.1.3')).toBe(1);
    expect(wiring.calls).toEqual([]);
    expect(output.error.join(' ')).toContain('persisted local V2');
    expect(output.error.join(' ')).not.toContain('move');
    expect(output.log.join(' ')).not.toContain('stores are ready');
    expect(inventoryUserVersion()).toBe(6);
  });

  it('lowers the inventory for a Core slot of 10.0.25 and holds it until the slot is switched', async () => {
    await writeInventoryV6();
    await writeTargetSlot('10.0.25');

    expect(await rollback()).toBeUndefined();

    expect(wiring.calls).toEqual(['stop', 'swap:b', 'lease held']);
    expect(leaseState()).toBe('lease free');
    expect(inventoryUserVersion()).toBe(5);
    expect(output.log).toContain(
      'Lowered the RFC-64 inventory database from schema v6 to v5 for 10.0.25, keeping every row 10.0.25 reads.',
    );
    expect(readFileSync(join(wiring.root, '.current-version'), 'utf-8')).toBe('10.0.25');
  });

  it('leaves the inventory alone when the target slot opens its schema', async () => {
    await writeInventoryV6();
    await writeTargetSlot('10.0.26');

    expect(await rollback()).toBeUndefined();

    expect(wiring.calls).toEqual(['stop', 'swap:b', 'lease held']);
    expect(inventoryUserVersion()).toBe(6);
    expect(output.log.join('\n')).not.toContain('RFC-64 inventory');
  });

  it('refuses before stopping the node when no down-migration or copy fits the target', async () => {
    await mkdir(join(wiring.root, 'rfc64-sync'), { recursive: true, mode: 0o700 });
    const database = new DatabaseSync(inventoryPath());
    database.exec(`CREATE TABLE future_schema (value TEXT); PRAGMA application_id = ${0x444b3634}; PRAGMA user_version = 7`);
    database.close();
    await writeTargetSlot('10.0.25');

    expect(await rollback()).toBe(1);

    expect(wiring.calls).toEqual([]);
    expect(output.error).toEqual([
      `Rollback refused: RFC-64 inventory database ${inventoryPath()} has schema v7; no exact down-migration `
        + 'and no restorable pre-migration copy brings it to schema v5 or older.',
      `10.0.25 opens inventory schema v5 at most. To roll back anyway, move ${inventoryPath()} aside first: `
        + '10.0.25 then starts with an empty inventory and syncs its catalog state again, and work recorded '
        + 'only in that database, such as pending private placement repairs, is lost.',
      'Nothing was changed.',
    ]);
  });

  it('keeps the current slot when the exact schema check fails after the node stopped', async () => {
    await writeInventoryV6();
    changeInventory('CREATE INDEX rollback_test_extra ON rfc64_private_placement_failures_v1 (state_json)');
    await writeTargetSlot('10.0.25');

    expect(await rollback()).toBe(1);

    expect(wiring.calls).toEqual(['stop']);
    expect(inventoryUserVersion()).toBe(6);
    expect(output.error.at(-1)).toBe(
      'Nothing was changed. The daemon is stopped: run "dkg start" to start 10.0.26 again.',
    );
    expect(leaseState()).toBe('lease free');
  });

  it('keeps the current slot, and says so, when readying the stores fails part-way', async () => {
    await writeInventoryV6();
    await writeTargetSlot('10.0.25');
    vi.mocked(prepareRfc64InventoryForRollbackV1).mockRejectedValueOnce(new Error('EIO: i/o error, rename'));

    expect(await rollback()).toBe(1);

    expect(wiring.calls).toEqual(['stop']);
    expect(output.error).toEqual([
      'Rollback stopped: EIO: i/o error, rename.',
      'The version was not switched. Check the RFC-64 inventory database before starting the node.',
    ]);
  });

  it('lowers the inventory before an Edge reinstall of 10.0.25 and holds it through the install', async () => {
    wiring.role = 'edge';
    await writeInventoryV6();
    await writeFile(join(wiring.root, 'previous-version'), '10.0.25\n');

    expect(await rollback()).toBeUndefined();

    expect(wiring.calls).toEqual(['stop', 'install:10.0.25', 'lease held']);
    expect(leaseState()).toBe('lease free');
    expect(inventoryUserVersion()).toBe(5);
    expect(output.log.at(-1)).toBe('Rolled back to 10.0.25. Run "dkg start" to start with the rolled-back version.');
  });

  it('says how to start the current version again when the Edge reinstall fails', async () => {
    wiring.role = 'edge';
    wiring.install = 'failed';
    await writeInventoryV6();
    await writeFile(join(wiring.root, 'previous-version'), '10.0.25\n');

    expect(await rollback()).toBe(1);

    expect(leaseState()).toBe('lease free');
    expect(output.error.at(-1)).toBe(
      'Rollback failed. Check logs and retry. The daemon is stopped: run "dkg start" to start 10.0.26 again.',
    );
  });

  it('does not touch the stores when the Edge daemon does not stop in time', async () => {
    wiring.role = 'edge';
    wiring.stops = false;
    await writeInventoryV6();
    await writeFile(join(wiring.root, 'previous-version'), '10.0.25\n');

    expect(await rollback()).toBe(1);

    expect(wiring.calls).toEqual(['stop']);
    expect(inventoryUserVersion()).toBe(6);
    expect(output.error).toEqual([
      'Rollback aborted because the daemon did not stop before its configured shutdown deadline.',
    ]);
  });

  it('restores the pre-migration copy when the database is not exactly the current schema, and says where the replaced one is', async () => {
    await writeInventoryV6();
    changeInventory('DROP TABLE rfc64_private_placement_failures_v1; PRAGMA user_version = 5');
    (await openInventoryV1(wiring.root)).close();
    changeInventory('CREATE INDEX rollback_test_extra ON rfc64_private_placement_failures_v1 (state_json)');

    expect(await rollback('--stores-for', '10.0.25')).toBeUndefined();

    expect(inventoryUserVersion()).toBe(5);
    expect(output.log).toContain(
      'Restored the RFC-64 inventory database from its schema v5 pre-migration copy for 10.0.25; the replaced '
        + `schema v7 database is kept at ${join(wiring.root, 'rfc64-sync', 'inventory-v1.schema-v7.before-rollback.sqlite3')}.`,
    );
  });

  it('asks for the interrupted rebuild to finish first', async () => {
    await writeInventoryV6();
    await writeFile(`${inventoryPath()}.rebuild-required`, '{}');

    expect(await rollback('--stores-for', '10.0.25')).toBe(1);

    expect(inventoryUserVersion()).toBe(6);
    expect(output.error.slice(1)).toEqual([
      'Start 10.0.26 once so it finishes rebuilding the database, stop it, then run "dkg rollback" again.',
      'Nothing was changed.',
    ]);
  });

  it('removes the confirmed catalog placements 10.0.26 cannot read before switching to it, and says which', async () => {
    await writeInventoryV6();
    addConfirmedPlacement();
    await writeTargetSlot('10.0.26');

    expect(await rollback()).toBeUndefined();

    expect(wiring.calls).toEqual(['stop', 'swap:b', 'lease held']);
    expect(inventoryUserVersion()).toBe(6);
    expect(confirmedPlacementCount()).toBe(0);
    expect(output.log).toContain(
      `Removed 1 confirmed catalog placement(s) that 10.0.26 cannot read (${confirmedUal}): these publications `
        + 'are confirmed on chain, and 10.0.26 does not finish their catalog step.',
    );
  });

  it('keeps the confirmed catalog placements when readying the stores for a release that reads them', async () => {
    await writeInventoryV6();
    addConfirmedPlacement();

    expect(await rollback('--stores-for', '10.0.27')).toBeUndefined();

    expect(confirmedPlacementCount()).toBe(1);
    expect(output.log.join('\n')).not.toContain('confirmed catalog placement');
  });

  it('readies the stores of a stopped node for a named version without switching versions', async () => {
    await writeInventoryV6();

    expect(await rollback('--stores-for', '10.0.25')).toBeUndefined();

    expect(wiring.calls).toEqual([]);
    expect(inventoryUserVersion()).toBe(5);
    expect(output.log.at(-1)).toBe('Local stores are ready for 10.0.25.');
  });

  it('refuses to ready the stores while the node runs', async () => {
    await writeInventoryV6();
    const running = await openInventoryV1(wiring.root);
    try {
      expect(await rollback('--stores-for', '10.0.25')).toBe(1);
    } finally {
      running.close();
    }

    expect(inventoryUserVersion()).toBe(INVENTORY_V1_USER_VERSION);
    expect(output.error).toEqual([
      `Rollback refused: RFC-64 inventory database ${inventoryPath()} is in use by another process.`,
      'Stop the node first. If a service manager restarts it, stop the service, then run "dkg rollback" again.',
      'Nothing was changed.',
    ]);
  });
});

/** The marketplace buyer's directory, one of its files, and the subscription its call is on. */
const marketplaceDir = () => join(wiring.root, 'marketplace');
const marketplaceFile = (name: string) => join(marketplaceDir(), name);
const BUYER_SUB = `0x${'aa'.repeat(32)}`;
const BUYER_KEY = 'dkgmk_00000000000000aa';
/** A nonce of the buyer's counter on its subscription, as its journal holds it. */
const nonceLine = (epoch: number, nonce: string) => `${JSON.stringify({ epoch, subscriptionId: BUYER_SUB, seller: '1', nonce })}\n`;

/** A buyer that started on the ledger: a key, and one call of epoch 7 on it, accepted at 40 wei. */
async function writeBuyerLedger(): Promise<void> {
  const ledger = new BuyerLedger(marketplaceDir());
  await ledger.makeKey({ keyId: BUYER_KEY, hash: 'ab'.repeat(32), label: 'agent', budget: '1000', services: null, rps: 1, expiresAt: null, at: 1 });
  const nonce = await ledger.takeNonce(7, BUYER_SUB, 1n);
  const call: Omit<HeldReceipt, 'state'> = {
    callId: `0x${'cc'.repeat(32)}`, epoch: 7, subscriptionId: BUYER_SUB, budgetIndex: 0, seller: '1', keyId: BUYER_KEY,
    request: {
      subscriptionId: BUYER_SUB, serviceId: BUYER_SUB, seller: '1', nonce: String(nonce), pricePerUnit: '1', maxUnits: '100',
      maxValueWei: '100', issuedAt: 4, expiry: 9,
    },
    signature: '0x01',
  };
  expect(await ledger.reserve(BUYER_KEY, 100n)).toBe(true);
  await ledger.recordSent({ ...call, state: 'open', problem: 'sent' });
  await ledger.recordAccepted({
    ...call, state: 'held', receiptSignature: '0x02',
    receipt: { requestDigest: call.callId, resultCommitment: call.callId, units: '40', valueWei: '40', completedAt: 5 },
  }, 5);
}

const linesOf = async (name: string) => (await readFile(marketplaceFile(name), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
/** Every file of the buyer's directory, with what it holds. */
const marketplaceFiles = async () =>
  Object.fromEntries(await Promise.all((await readdir(marketplaceDir())).sort().map(async (f) => [f, await readFile(marketplaceFile(f), 'utf8')])));

describe('dkg rollback hands the marketplace buyer\'s ledger back to a release before it', () => {
  const handedBack = (target: string) =>
    `Handed the marketplace buyer's ledger back to the journals ${target} reads: 1 access key(s), 1 nonce counter(s), `
      + '1 call(s) not made final and 0 epoch(s) made final. '
      + `The ledger is kept as ${marketplaceFile('buyer-ledger.before-rollback.jsonl')}; the next update reads the journals again.`;
  const moveAside = (journal: string, target: string) =>
    `To roll back anyway, first move aside the files whose records can be lost: ${marketplaceFile(journal)}, for ${target} `
      + `to get the ledger's state, or ${marketplaceFile('buyer-ledger.jsonl')}, for ${target} to read the journals as they are.`;
  const changedSince = (journal: string, target: string) => [
    `Rollback refused: the marketplace buyer's journals ${marketplaceFile(journal)} changed after `
      + `${marketplaceFile('buyer-ledger.jsonl')} read them. A release without the ledger wrote them since, and handing the `
      + `ledger back to ${target} would overwrite what it wrote.`,
    moveAside(journal, target),
  ];
  const unrecorded = (journal: string, target: string) => [
    `Rollback refused: the marketplace buyer's journals ${marketplaceFile(journal)} hold records, and `
      + `${marketplaceFile('buyer-ledger.jsonl')} has no record of reading them, so it cannot tell whether a release without `
      + `the ledger wrote them after the update. Handing the ledger back to ${target} would overwrite them.`,
    moveAside(journal, target),
  ];

  beforeEach(() => {
    wiring.current = MARKETPLACE_BUYER_LEDGER_FIRST_RELEASE;
  });

  it('writes the journals before switching a Core to 10.1.3, and keeps the ledger aside', async () => {
    await writeBuyerLedger();
    const ledger = await readFile(marketplaceFile('buyer-ledger.jsonl'), 'utf8');
    await writeTargetSlot('10.1.3');

    expect(await rollback()).toBeUndefined();

    expect(wiring.calls).toEqual(['stop', 'swap:b', 'no inventory']);
    expect(output.error).toEqual([]);
    expect(output.log).toContain(handedBack('10.1.3'));
    expect(await linesOf('access-keys.jsonl')).toEqual([{
      type: 'make', keyId: BUYER_KEY, hash: 'ab'.repeat(32), label: 'agent', budget: '1000', services: null, rps: 1, expiresAt: null, at: 1,
      spent: '40', lastUsedAt: 5,
    }]);
    expect(await linesOf('buyer-nonces.jsonl')).toEqual([{ epoch: 7, subscriptionId: BUYER_SUB, seller: '1', nonce: '0' }]);
    expect((await linesOf('buyer-receipts.jsonl')).map((r) => [r.callId, r.state, 'charge' in r])).toEqual([[`0x${'cc'.repeat(32)}`, 'held', false]]);
    expect(existsSync(marketplaceFile('buyer-ledger.jsonl'))).toBe(false);
    // Kept as it was, with what the hand-back wrote recorded last.
    expect((await readFile(marketplaceFile('buyer-ledger.before-rollback.jsonl'), 'utf8')).startsWith(ledger)).toBe(true);
  });

  it('writes the journals before an Edge reinstall of 10.1.3', async () => {
    wiring.role = 'edge';
    await writeBuyerLedger();
    await writeFile(join(wiring.root, 'previous-version'), '10.1.3\n');

    expect(await rollback()).toBeUndefined();

    expect(wiring.calls).toEqual(['stop', 'install:10.1.3', 'no inventory']);
    expect(output.log).toContain(handedBack('10.1.3'));
    expect(existsSync(marketplaceFile('buyer-ledger.jsonl'))).toBe(false);
  });

  it('leaves the ledger to a release that reads it', async () => {
    await writeBuyerLedger();
    const files = await marketplaceFiles();
    await writeTargetSlot('10.1.4');

    expect(await rollback()).toBeUndefined();

    expect(wiring.calls).toEqual(['stop', 'swap:b', 'no inventory']);
    expect(await marketplaceFiles()).toEqual(files);
    expect(output.log.join('\n')).not.toContain('marketplace');
  });

  it('rolls back a node without the ledger as before', async () => {
    await writeTargetSlot('10.1.3');
    expect(await rollback()).toBeUndefined();
    expect(wiring.calls).toEqual(['stop', 'swap:b', 'no inventory']);
    expect(output.error).toEqual([]);
    expect(output.log.join('\n')).not.toContain('marketplace');
    expect(existsSync(marketplaceDir())).toBe(false);

    // A buyer that never started on the ledger keeps its journals as they are.
    output.log.length = 0;
    wiring.calls.length = 0;
    await mkdir(marketplaceDir(), { recursive: true });
    await writeFile(marketplaceFile('access-keys.jsonl'), `${JSON.stringify({ type: 'make', keyId: BUYER_KEY, hash: 'ab'.repeat(32) })}\n`);
    const files = await marketplaceFiles();
    expect(await rollback()).toBeUndefined();
    expect(wiring.calls).toEqual(['stop', 'swap:b', 'no inventory']);
    expect(await marketplaceFiles()).toEqual(files);
    expect(output.log.join('\n')).not.toContain('marketplace');
  });

  it('refuses before stopping the node when the journals changed after the ledger read them', async () => {
    // The ledger read the buyer's nonce journal on its first start; a release without the ledger wrote it again since.
    await mkdir(marketplaceDir(), { recursive: true });
    await writeFile(marketplaceFile('buyer-nonces.jsonl'), nonceLine(6, '0'));
    await writeBuyerLedger();
    await appendFile(marketplaceFile('buyer-nonces.jsonl'), nonceLine(7, '3'));
    const files = await marketplaceFiles();
    await writeTargetSlot('10.1.3');

    expect(await rollback()).toBe(1);

    expect(wiring.calls).toEqual([]);
    expect(output.error).toEqual([...changedSince('buyer-nonces.jsonl', '10.1.3'), 'Nothing was changed.']);
    expect(await marketplaceFiles()).toEqual(files);

    // Readying the stores of a stopped node for that release refuses the same way.
    output.error.length = 0;
    expect(await rollback('--stores-for', '10.1.3')).toBe(1);
    expect(output.error).toEqual([...changedSince('buyer-nonces.jsonl', '10.1.3'), 'Nothing was changed.']);
    expect(await marketplaceFiles()).toEqual(files);
  });

  it('refuses for journals that hold records a ledger with no record of them cannot vouch for', async () => {
    // A buyer that started on the ledger, with no journals to read; a release without the ledger wrote one since.
    await writeBuyerLedger();
    await appendFile(marketplaceFile('buyer-nonces.jsonl'), nonceLine(7, '3'));
    const files = await marketplaceFiles();
    await writeTargetSlot('10.1.3');

    expect(await rollback()).toBe(1);

    expect(wiring.calls).toEqual([]);
    expect(output.error).toEqual([...unrecorded('buyer-nonces.jsonl', '10.1.3'), 'Nothing was changed.']);
    expect(await marketplaceFiles()).toEqual(files);
  });

  it('refuses to hand the ledger back while the node runs', async () => {
    await writeBuyerLedger();
    await writeFile(join(wiring.root, 'daemon.pid'), String(process.pid));
    const files = await marketplaceFiles();

    expect(await rollback('--stores-for', '10.1.3')).toBe(1);

    expect(output.error).toEqual([
      `Rollback refused: the node is running (PID ${process.pid}) and writes the marketplace buyer's ledger.`,
      'Stop the node first. If a service manager restarts it, stop the service, then run "dkg rollback" again. '
        + `If no node runs, remove the stale ${join(wiring.root, 'daemon.pid')}.`,
      'Nothing was changed.',
    ]);
    expect(await marketplaceFiles()).toEqual(files);
  });

  it('keeps the current slot, and says so, when the hand-back fails', async () => {
    await writeBuyerLedger();
    await writeTargetSlot('10.1.3');
    vi.mocked(handBackBuyerLedger).mockRejectedValueOnce(new Error('EIO: i/o error, write'));

    expect(await rollback()).toBe(1);

    expect(wiring.calls).toEqual(['stop']);
    expect(output.error).toEqual([
      'Rollback stopped: the marketplace buyer\'s ledger could not be handed back: EIO: i/o error, write.',
      'The version was not switched. Run "dkg rollback" again once the marketplace buyer\'s files can be written, '
        + 'or "dkg start" to start 10.1.4 again.',
    ]);
    expect(existsSync(marketplaceFile('buyer-ledger.jsonl'))).toBe(true);
  });

  it.each<[string, () => Promise<void>]>([
    ['a Core', () => writeTargetSlot('10.1.3')],
    ['an Edge', () => { wiring.role = 'edge'; return writeFile(join(wiring.root, 'previous-version'), '10.1.3\n'); }],
  ])('keeps %s on the current version when the journals are written after the node stopped', async (_node, target) => {
    const actual = await vi.importActual<typeof import('@origintrail-official/dkg-marketplace')>('@origintrail-official/dkg-marketplace');
    await writeInventoryV6();
    await mkdir(marketplaceDir(), { recursive: true });
    await writeFile(marketplaceFile('buyer-nonces.jsonl'), nonceLine(6, '0'));
    await writeBuyerLedger();
    await target();
    // Planned ready before and after the stop; a release without the ledger writes its nonce journal as the hand-back starts.
    vi.mocked(handBackBuyerLedger).mockImplementationOnce(async (dir) => {
      await appendFile(marketplaceFile('buyer-nonces.jsonl'), nonceLine(7, '3'));
      wiring.calls.push(`hand back:${leaseState()}`);
      return actual.handBackBuyerLedger(dir);
    });
    const files = await marketplaceFiles();

    expect(await rollback()).toBe(1);

    expect(wiring.calls).toEqual(['stop', 'hand back:lease held']);
    expect(leaseState()).toBe('lease free');
    expect(output.error).toEqual([
      ...changedSince('buyer-nonces.jsonl', '10.1.3'),
      'The version was not switched. Run "dkg rollback" again once the files are moved aside as above, '
        + 'or "dkg start" to start 10.1.4 again.',
    ]);
    // The ledger as it was, the journal with what that release wrote, and nothing handed back.
    expect(await marketplaceFiles()).toEqual({ ...files, 'buyer-nonces.jsonl': `${files['buyer-nonces.jsonl']}${nonceLine(7, '3')}` });
  });

  it('hands the ledger back last, under the inventory lease, after the inventory is lowered', async () => {
    const actual = await vi.importActual<typeof import('@origintrail-official/dkg-marketplace')>('@origintrail-official/dkg-marketplace');
    await writeInventoryV6();
    await writeBuyerLedger();
    await writeTargetSlot('10.0.25');
    vi.mocked(handBackBuyerLedger).mockImplementationOnce(async (dir) => {
      wiring.calls.push(`hand back:${leaseState()}:v${inventoryUserVersion()}`);
      return actual.handBackBuyerLedger(dir);
    });

    expect(await rollback()).toBeUndefined();

    expect(wiring.calls).toEqual(['stop', 'hand back:lease held:v5', 'swap:b', 'lease held']);
    expect(output.log).toContain(handedBack('10.0.25'));
  });
});

const MEMBER ='did:dkg:context-graph:rollback/_verifiable_memory/0xab/1';
const READ_GRAPH = 'did:dkg:context-graph:rollback/_~read/cg/_verifiable_memory';
const READ_STATE = 'did:dkg:context-graph:rollback/_~read/state';
// A graph of a context graph whose ID has a `_read` segment, named like a read graph would be under it.
const LEGACY = 'did:dkg:context-graph:rollback/_read/cg/_shared_memory';

/** An embedded store file holding member graphs and a read-graph partition. */
async function writeStoreWithReadGraphs(): Promise<string> {
  const path = join(wiring.root, 'store.nq');
  const store = new OxigraphStore(path);
  await store.insert([MEMBER, LEGACY, READ_GRAPH, READ_STATE].map((graph) => ({ graph, subject: 'urn:s', predicate: 'urn:p', object: '"v"' })));
  await store.close();
  wiring.store = { backend: 'oxigraph-persistent', options: { path } };
  return path;
}

async function storedGraphs(path: string): Promise<string[]> {
  const store = new OxigraphStore(path);
  try {
    const result = await store.query('SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } }');
    return result.type === 'bindings' ? result.bindings.map((row) => row.g!).sort() : [];
  } finally {
    await store.close();
  }
}

describe('dkg rollback drops read-graph partitions', () => {
  it('drops them after the inventory is held when the data directory notes them', async () => {
    const path = await writeStoreWithReadGraphs();
    await writeFile(join(wiring.root, 'read-graph-partitions'), 'note\n');
    await writeInventoryV6();
    await writeTargetSlot('10.0.26');

    expect(await rollback()).toBeUndefined();

    expect(wiring.calls).toEqual(['stop', 'swap:b', 'lease held']);
    expect(await storedGraphs(path)).toEqual([LEGACY, MEMBER].sort());
    expect(existsSync(join(wiring.root, 'read-graph-partitions'))).toBe(false);
    expect(output.log).toContain(
      'Dropped 2 read-graph partition graph(s) for 10.0.26; read graphs are rebuilt from the stored data.',
    );
  });

  it('drops them when there is no inventory to hold', async () => {
    const path = await writeStoreWithReadGraphs();
    await writeFile(join(wiring.root, 'read-graph-partitions'), 'note\n');
    await writeTargetSlot('10.0.26');

    expect(await rollback()).toBeUndefined();

    expect(wiring.calls).toEqual(['stop', 'swap:b', 'no inventory']);
    expect(await storedGraphs(path)).toEqual([LEGACY, MEMBER].sort());
    expect(existsSync(join(wiring.root, 'read-graph-partitions'))).toBe(false);
  });

  it('does not open the triple store without the note', async () => {
    const path = await writeStoreWithReadGraphs();
    await writeInventoryV6();
    await writeTargetSlot('10.0.26');

    expect(await rollback()).toBeUndefined();

    expect(await storedGraphs(path)).toEqual([MEMBER, LEGACY, READ_STATE, READ_GRAPH].sort());
    expect(output.log.join('\n')).not.toContain('read-graph');
  });

  it('keeps the current slot, the note and the inventory when the read graphs cannot be dropped', async () => {
    wiring.store = { backend: 'no-such-backend' };
    await writeFile(join(wiring.root, 'read-graph-partitions'), 'note\n');
    await writeInventoryV6();
    // 10.0.25 cannot read confirmed placements; they are removed only once the read graphs are gone.
    addConfirmedPlacement();
    await writeTargetSlot('10.0.25');

    expect(await rollback()).toBe(1);
    expect(confirmedPlacementCount()).toBe(1);

    expect(wiring.calls).toEqual(['stop']);
    expect(leaseState()).toBe('lease free');
    expect(existsSync(join(wiring.root, 'read-graph-partitions'))).toBe(true);
    expect(output.error[0]).toMatch(/^Rollback stopped: the read graphs could not be dropped: Unknown TripleStore backend/);
    expect(output.error[1]).toBe('The version was not switched. Run "dkg rollback" again once the triple store can be '
      + 'opened, or "dkg start" to start 10.0.26 again.');
  });

  it('keeps the note when the store cannot persist the drop', async () => {
    await writeFile(join(wiring.root, 'read-graph-partitions'), 'note\n');
    const store = new OxigraphStore();
    await store.insert([{ graph: READ_GRAPH, subject: 'urn:s', predicate: 'urn:p', object: '"v"' }]);
    try {
      await expect(dropReadGraphsForRollback(wiring.root, () => undefined, async () => ({
        store, close: async () => { throw new Error('could not write the store file'); },
      }))).rejects.toThrow('could not write the store file');
      expect(existsSync(join(wiring.root, 'read-graph-partitions'))).toBe(true);
    } finally { await store.close(); }
  });

  it('closes the store and keeps the note when the store cannot list its graphs', async () => {
    await writeFile(join(wiring.root, 'read-graph-partitions'), 'note\n');
    const closed: string[] = [];
    const store = new OxigraphStore();
    store.query = async () => { throw new Error('store went away'); };
    await expect(dropReadGraphsForRollback(wiring.root, () => undefined, async () => ({
      store, close: async () => { closed.push('closed'); throw new Error('close failed too'); },
    }))).rejects.toThrow('store went away');
    expect(closed).toEqual(['closed']);
    expect(existsSync(join(wiring.root, 'read-graph-partitions'))).toBe(true);
  });

  it('keeps the note when the drop fails part-way, and a second run drops the rest', async () => {
    const note = join(wiring.root, 'read-graph-partitions');
    await writeFile(note, 'note\n');
    const store = new OxigraphStore();
    await store.insert([MEMBER, READ_GRAPH, READ_STATE].map((graph) => ({ graph, subject: 'urn:s', predicate: 'urn:p', object: '"v"' })));
    const dropGraph = store.dropGraph.bind(store);
    let drops = 0;
    store.dropGraph = async (graph, options) => {
      drops += 1;
      if (drops === 2) throw new Error('store went away');
      return dropGraph(graph, options);
    };
    const closed: string[] = [];
    const open = async () => ({ store, close: async () => { closed.push('closed'); } });
    try {
      await expect(dropReadGraphsForRollback(wiring.root, () => undefined, open)).rejects.toThrow('store went away');
      expect(closed).toEqual(['closed']);
      expect(existsSync(note)).toBe(true);
      // The state graph went first; the read graph is still there.
      expect(await store.hasGraph(READ_STATE)).toBe(false);
      expect(await store.hasGraph(READ_GRAPH)).toBe(true);
      expect(await dropReadGraphsForRollback(wiring.root, () => undefined, open)).toBe(1);
      expect(closed).toEqual(['closed', 'closed']);
      expect(existsSync(note)).toBe(false);
      expect(await store.hasGraph(READ_GRAPH)).toBe(false);
      expect(await store.hasGraph(MEMBER)).toBe(true);
    } finally { await store.close(); }
  });
});

describe('rollback store helpers', () => {
  it('reads the slot version from the git or the npm layout', async () => {
    const gitSlot = join(wiring.root, 'git-slot');
    const npmSlot = join(wiring.root, 'npm-slot');
    await mkdir(join(gitSlot, 'packages', 'cli'), { recursive: true });
    await writeFile(join(gitSlot, 'packages', 'cli', 'package.json'), JSON.stringify({ version: '10.0.25' }));
    await mkdir(join(npmSlot, 'node_modules', '@origintrail-official', 'dkg'), { recursive: true });
    await writeFile(
      join(npmSlot, 'node_modules', '@origintrail-official', 'dkg', 'package.json'),
      JSON.stringify({ version: '10.0.24' }),
    );

    expect(readSlotRelease(join(gitSlot, 'packages', 'cli', 'dist', 'cli.js')).version).toBe('10.0.25');
    expect(readSlotRelease(join(npmSlot, 'node_modules', '@origintrail-official', 'dkg', 'dist', 'cli.js')).version).toBe('10.0.24');
    expect(readSlotRelease(join(wiring.root, 'empty-slot', 'dist', 'cli.js')).version).toBeNull();
  });

  it('maps release versions to the newest inventory schema they open, as update selection orders them', () => {
    expect([
      '10.0.9', '10.0.10', 'v10.0.14', '10.0.16', '10.0.17', '10.0.25', '10.0.26-rc.1',
      '10.0.26', ' 10.0.27+build.5 ', '10.1.0', '10.1.4-rc.1', '10.1.4', '11.0.0', 'latest', '10.0',
    ].map(inventoryUserVersionForRelease)).toEqual([0, 2, 3, 4, 5, 5, 5, 6, 6, 6, 6, 7, 7, null, null]);
  });

  it('treats releases before 10.0.27, and versions it cannot read, as reading only version 1 placement repairs', () => {
    expect(['10.0.25', '10.0.26', '10.0.27-rc.1', '10.0.27', '10.0.28', '10.1.0', 'latest'].map(readsOnlyLegacyPlacementRepairs))
      .toEqual([true, true, true, false, false, false, true]);
    expect(readsOnlyLegacyPlacementRepairs(null)).toBe(true);
  });

  it('treats releases before the buyer ledger, and versions it cannot read, as reading the journals it replaced', () => {
    expect(['10.1.0', '10.1.3', '10.1.4-rc.1', '10.1.4', ' 10.1.4+build.5 ', '10.1.5', '10.2.0', 'latest'].map(readsLegacyBuyerJournals))
      .toEqual([true, true, true, false, false, false, false, true]);
    expect(readsLegacyBuyerJournals(null)).toBe(true);
  });

  it('plans for the oldest schema it can write when the target version is unknown', async () => {
    await writeInventoryV6();
    changeInventory('PRAGMA user_version = 7');
    const io = { log: vi.fn(), error: vi.fn() };

    expect(await checkRollbackStores(wiring.root, null, '10.0.26', io)).toBe(false);

    expect(io.error).toHaveBeenCalledWith(expect.stringContaining(
      'the rollback target opens inventory schema v5 at most',
    ));
  });
});
