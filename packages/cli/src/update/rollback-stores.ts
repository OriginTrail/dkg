import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  INVENTORY_SCHEMA_FIRST_RELEASES_V1,
  planRfc64InventoryRollbackV1,
  prepareRfc64InventoryForRollbackV1,
  RFC64_CONFIRMED_CATALOG_PLACEMENT_FIRST_RELEASE_V1,
  RFC64_INVENTORY_ROLLBACK_FLOOR_USER_VERSION_V1,
  Rfc64InventoryRollbackRefusedErrorV1,
} from '@origintrail-official/dkg-agent/rfc64/inventory-v1/rollback';
import type { BuyerLedgerHandBack } from '@origintrail-official/dkg-marketplace';
import { DkgHomeFiles, isProcessRunning } from '../config.js';
import { compareSemver } from './npm-registry.js';
import { dropReadGraphsForRollback } from './rollback-read-graphs.js';

// A store that a newer release migrated must be handed back in a form the
// rollback target opens, or the target stops at start. Each store whose
// migrated form an older release refuses is readied here, and the triple
// store's read graphs are dropped. The marketplace buyer's ledger is handed
// back to the journals it replaced, which the releases before it read.

/**
 * The first release that keeps the marketplace buyer's access keys, nonce
 * counters and calls in one ledger, `marketplace/buyer-ledger.jsonl`, in place
 * of the journals the releases before it read.
 */
export const MARKETPLACE_BUYER_LEDGER_FIRST_RELEASE = '10.1.4';

export interface RollbackStoresIo {
  log(message: string): void;
  error(message: string): void;
}

/** Stores readied for the target version; release once the target is installed. */
export interface PreparedRollbackStores {
  release(): void;
}

export const consoleRollbackStoresIo: RollbackStoresIo = {
  log: (message) => console.log(message),
  error: (message) => console.error(message),
};

/** The release in a blue-green slot, from its git or npm layout. */
export function readSlotVersion(slotDir: string): string | null {
  for (const pkgPath of [
    join(slotDir, 'packages', 'cli', 'package.json'),
    join(slotDir, 'node_modules', '@origintrail-official', 'dkg', 'package.json'),
  ]) {
    try {
      const version = String((JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: string }).version ?? '').trim();
      if (version) return version;
    } catch { /* try next */ }
  }
  return null;
}

/**
 * The newest inventory schema `release` opens: 0 for releases before the
 * inventory, null when the version cannot be read. A prerelease counts as
 * older than its release, as in update target selection.
 */
export function inventoryUserVersionForRelease(release: string): number | null {
  let userVersion = 0;
  for (const entry of INVENTORY_SCHEMA_FIRST_RELEASES_V1) {
    const order = compareSemver(release, entry.release);
    if (Number.isNaN(order)) return null;
    if (order >= 0) userVersion = entry.userVersion;
  }
  return userVersion;
}

function inventoryUserVersionFor(targetVersion: string | null): number {
  const known = targetVersion === null ? null : inventoryUserVersionForRelease(targetVersion);
  // A release this build cannot read gets the oldest schema it can write
  // without losing a row, which every release since 10.0.17 opens.
  return known ?? RFC64_INVENTORY_ROLLBACK_FLOOR_USER_VERSION_V1;
}

function targetName(targetVersion: string | null): string {
  return targetVersion ?? 'the rollback target';
}

/** A release before 10.0.27, or one this build cannot read, reads only version 1 placement repairs. */
export function readsOnlyLegacyPlacementRepairs(targetVersion: string | null): boolean {
  if (targetVersion === null) return true;
  const order = compareSemver(targetVersion, RFC64_CONFIRMED_CATALOG_PLACEMENT_FIRST_RELEASE_V1);
  return Number.isNaN(order) || order < 0;
}

/** A release before the buyer ledger, or one this build cannot read, reads the buyer's journals the ledger replaced. */
export function readsLegacyBuyerJournals(targetVersion: string | null): boolean {
  if (targetVersion === null) return true;
  const order = compareSemver(targetVersion, MARKETPLACE_BUYER_LEDGER_FIRST_RELEASE);
  return Number.isNaN(order) || order < 0;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The marketplace buyer's ledger planned, or handed back, for the target:
 * null when the target reads the ledger itself, or the node keeps no
 * marketplace data, in which case the marketplace is not even loaded.
 */
async function buyerLedgerHandBack(
  dataDir: string,
  targetVersion: string | null,
  step: 'plan' | 'hand back',
): Promise<BuyerLedgerHandBack | null> {
  const dir = join(dataDir, 'marketplace');
  if (!readsLegacyBuyerJournals(targetVersion) || !existsSync(dir)) return null;
  const { handBackBuyerLedger, planBuyerLedgerHandBack } = await import('@origintrail-official/dkg-marketplace');
  return step === 'plan' ? planBuyerLedgerHandBack(dir) : handBackBuyerLedger(dir);
}

function buyerLedgerRefusalLines(refusal: Extract<BuyerLedgerHandBack, { outcome: 'refused' }>, target: string): string[] {
  const shown = refusal.lacks.slice(0, 3).join('; ');
  const more = refusal.lacks.length > 3 ? `; and ${refusal.lacks.length - 3} more` : '';
  return [
    `Rollback refused: the marketplace buyer's journals ${refusal.journals.join(', ')} hold records that `
      + `${refusal.ledger} does not (${shown}${more}). A release without that ledger wrote them after the ledger `
      + `was made, and handing the ledger back to ${target} would overwrite them.`,
    `To roll back anyway, first move aside the files whose records can be lost: the three journals, for ${target} `
      + `to get the ledger's state, or ${refusal.ledger}, for ${target} to read the journals as they are.`,
  ];
}

/** Whether the buyer's ledger is to be handed back to the target, or why it cannot be. Changes nothing. */
async function planBuyerLedger(
  dataDir: string,
  targetVersion: string | null,
): Promise<{ readonly refusal: readonly string[] } | { readonly handBack: boolean }> {
  let plan: BuyerLedgerHandBack | null;
  try {
    plan = await buyerLedgerHandBack(dataDir, targetVersion, 'plan');
  } catch (error) {
    return {
      refusal: [`Rollback refused: the marketplace buyer's ledger in ${join(dataDir, 'marketplace')} could not be read: ${messageOf(error)}.`],
    };
  }
  if (plan?.outcome === 'refused') return { refusal: buyerLedgerRefusalLines(plan, targetName(targetVersion)) };
  return { handBack: plan?.outcome === 'ready' };
}

/** The process the node's pid file names, while it runs. */
async function runningNodePid(dataDir: string): Promise<number | null> {
  const pid = await new DkgHomeFiles(dataDir).readPid();
  return pid !== null && Number.isInteger(pid) && pid > 0 && isProcessRunning(pid) ? pid : null;
}

function removedPlacementsLine(ualsRemoved: readonly string[], target: string): string {
  const shown = ualsRemoved.slice(0, 3).join(', ');
  const more = ualsRemoved.length > 3 ? ` and ${ualsRemoved.length - 3} more` : '';
  return `Removed ${ualsRemoved.length} confirmed catalog placement(s) that ${target} cannot read (${shown}${more}): `
    + `these publications are confirmed on chain, and ${target} does not finish their catalog step.`;
}

function refusalLines(
  refusal: Rfc64InventoryRollbackRefusedErrorV1,
  targetVersion: string | null,
  currentVersion: string,
  state: string,
): string[] {
  const target = targetName(targetVersion);
  const lines = [`Rollback refused: ${refusal.message}.`];
  if (refusal.reason === 'in-use') {
    lines.push(
      'Stop the node first. If a service manager restarts it, stop the service, then run "dkg rollback" again.',
    );
  } else if (refusal.reason === 'pending-rebuild') {
    lines.push(
      `Start ${currentVersion} once so it finishes rebuilding the database, stop it, then run "dkg rollback" again.`,
    );
  } else {
    lines.push(
      `${target} opens inventory schema v${refusal.maxUserVersion} at most. To roll back anyway, move `
        + `${refusal.databasePath} aside first: ${target} then starts with an empty inventory and syncs its `
        + 'catalog state again, and work recorded only in that database, such as pending private '
        + 'placement repairs, is lost.',
    );
  }
  lines.push(state);
  return lines;
}

/**
 * Before anything stops: false, after saying why, when the target could not
 * be given stores it opens. The node keeps running in that case.
 */
export async function checkRollbackStores(
  dataDir: string,
  targetVersion: string | null,
  currentVersion: string,
  io: RollbackStoresIo = consoleRollbackStoresIo,
): Promise<boolean> {
  try {
    planRfc64InventoryRollbackV1(dataDir, inventoryUserVersionFor(targetVersion));
  } catch (error) {
    if (!(error instanceof Rfc64InventoryRollbackRefusedErrorV1)) throw error;
    for (const line of refusalLines(error, targetVersion, currentVersion, 'Nothing was changed.')) {
      io.error(line);
    }
    return false;
  }
  const buyerLedger = await planBuyerLedger(dataDir, targetVersion);
  if (!('refusal' in buyerLedger)) return true;
  for (const line of [...buyerLedger.refusal, 'Nothing was changed.']) io.error(line);
  return false;
}

/**
 * With the daemon stopped, ready the stores for the target version. Holds
 * the inventory lease until `release()`, so a node restarted before the
 * version switch cannot migrate the stores forward again. Null, after saying
 * why, when the rollback must stop.
 */
export async function prepareRollbackStores(
  dataDir: string,
  targetVersion: string | null,
  currentVersion: string,
  io: RollbackStoresIo = consoleRollbackStoresIo,
  stoppedState = `Nothing was changed. The daemon is stopped: run "dkg start" to start ${currentVersion} again.`,
): Promise<PreparedRollbackStores | null> {
  const target = targetName(targetVersion);
  // The marketplace buyer's ledger is checked before anything changes, and
  // handed back last, under the inventory lease where there is one. A node
  // that runs would go on writing the ledger after it was handed back.
  const buyerLedger = await planBuyerLedger(dataDir, targetVersion);
  if ('refusal' in buyerLedger) {
    for (const line of [...buyerLedger.refusal, stoppedState]) io.error(line);
    return null;
  }
  const runningPid = buyerLedger.handBack ? await runningNodePid(dataDir) : null;
  if (runningPid !== null) {
    io.error(`Rollback refused: the node is running (PID ${runningPid}) and writes the marketplace buyer's ledger.`);
    io.error('Stop the node first. If a service manager restarts it, stop the service, then run "dkg rollback" again. '
      + `If no node runs, remove the stale ${join(dataDir, 'daemon.pid')}.`);
    io.error('Nothing was changed.');
    return null;
  }
  // The daemon is stopped. Where there is an inventory, its lease is held while
  // the read graphs are dropped, and the drop comes before the inventory
  // changes, so a drop that fails leaves both stores as they were.
  let dropped: number | null | undefined;
  let dropFailure: { readonly error: unknown } | undefined;
  const dropReadGraphs = async (): Promise<void> => {
    try {
      dropped = await dropReadGraphsForRollback(dataDir, (message) => io.log(message));
    } catch (error) {
      dropFailure = { error };
      throw error;
    }
  };
  const stopForDrop = (error: unknown): null => {
    io.error(`Rollback stopped: the read graphs could not be dropped: ${error instanceof Error ? error.message : String(error)}.`);
    io.error(`The version was not switched. Run "dkg rollback" again once the triple store can be opened, `
      + `or "dkg start" to start ${currentVersion} again.`);
    return null;
  };
  let prepared: Awaited<ReturnType<typeof prepareRfc64InventoryForRollbackV1>>;
  try {
    prepared = await prepareRfc64InventoryForRollbackV1(dataDir, inventoryUserVersionFor(targetVersion), {
      removeConfirmedCatalogPlacements: readsOnlyLegacyPlacementRepairs(targetVersion),
      beforeChange: dropReadGraphs,
    });
    if (prepared.removedConfirmedCatalogPlacements.length > 0) {
      io.log(removedPlacementsLine(prepared.removedConfirmedCatalogPlacements, target));
    }
    if (prepared.outcome === 'downgraded') {
      io.log(
        `Lowered the RFC-64 inventory database from schema v${prepared.fromVersion} to v${prepared.toVersion} `
          + `for ${target}, keeping every row ${target} reads.`,
      );
    } else if (prepared.outcome === 'restored') {
      io.log(
        `Restored the RFC-64 inventory database from its schema v${prepared.toVersion} pre-migration copy `
          + `for ${target}; the replaced schema v${prepared.fromVersion} database is kept at ${prepared.keptPath}.`,
      );
    }
  } catch (error) {
    if (dropFailure !== undefined) return stopForDrop(dropFailure.error);
    if (error instanceof Rfc64InventoryRollbackRefusedErrorV1) {
      for (const line of refusalLines(error, targetVersion, currentVersion, stoppedState)) io.error(line);
    } else {
      io.error(`Rollback stopped: ${error instanceof Error ? error.message : String(error)}.`);
      io.error(`The version was not switched. Check the RFC-64 inventory database before starting the node.`);
    }
    return null;
  }
  if (dropped === undefined) {
    // There was no inventory to lease, and nothing has changed yet.
    try {
      await dropReadGraphs();
    } catch (error) {
      prepared.release();
      return stopForDrop(error);
    }
  }
  if (typeof dropped === 'number') {
    io.log(`Dropped ${dropped} read-graph partition graph(s) for ${target}; read graphs are rebuilt from the stored data.`);
  }
  if (buyerLedger.handBack) {
    const stopForHandBack = (lines: readonly string[]): null => {
      prepared.release();
      for (const line of lines) io.error(line);
      io.error(`The version was not switched. Run "dkg rollback" again once the marketplace buyer's files can be written, `
        + `or "dkg start" to start ${currentVersion} again.`);
      return null;
    };
    let handedBack: BuyerLedgerHandBack | null;
    try {
      handedBack = await buyerLedgerHandBack(dataDir, targetVersion, 'hand back');
    } catch (error) {
      return stopForHandBack([`Rollback stopped: the marketplace buyer's ledger could not be handed back: ${messageOf(error)}.`]);
    }
    if (handedBack?.outcome === 'refused') return stopForHandBack(buyerLedgerRefusalLines(handedBack, target));
    if (handedBack?.outcome === 'handed-back') {
      io.log(`Handed the marketplace buyer's ledger back to the journals ${target} reads: ${handedBack.keys} access key(s), `
        + `${handedBack.nonceCounters} nonce counter(s), ${handedBack.calls} call(s) not made final and ${handedBack.finals} `
        + `epoch(s) made final. The ledger is kept as ${handedBack.keptAt}; the next update reads the journals again.`);
    }
  }
  return prepared;
}
