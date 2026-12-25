// SPDX-License-Identifier: Apache-2.0

/**
 * GH#3134 — expired shares of an author whose list has no room for all of the author's shares. The
 * projection refuses such an inventory before it reads any row's shared copy, so it never comes to
 * the failure that sweeps expired rows out (`finalized-row-heal.ts`), and the list would stay full
 * of shares that no node holds any more. So a refusal for a full list sweeps as well, at most once an
 * hour for each graph and author. A projection that found a listed share without its copy sweeps at
 * once, as that share stops the list. Either way the rows go in parts of at most `PART_ROWS`, each
 * under one signature. With more rows than a list holds the sweep hands back once a part has removed
 * something, so that the lists of other graphs and authors get their turn, and the next attempt goes
 * on where it stopped.
 */
import type { SwmAuthorInventoryRowV1 } from '@origintrail-official/dkg-core';

import type { FinalizedRowRemovalOutcomeV1 } from './finalized-row-heal.js';

type Row = Readonly<SwmAuthorInventoryRowV1>;

export const FULL_INVENTORY_SWEEP_INTERVAL_MS_V1 = 60 * 60_000;
const PART_ROWS = 100;

interface FullInventorySweepV1 {
  readonly startedAtMs: number;
  /** The assets whose rows this sweep has looked at. */
  readonly examined: Set<string>;
  finished: boolean;
}

const SWEEPS_V1 = new WeakMap<object, Map<string, FullInventorySweepV1>>();

/** The row of exactly this share: the same content shared again has the same version and seal. */
export function inventoryRowIdentityV1(
  { kaUal, assertionVersion, sealDigest, shareOperationId }: Row,
): Pick<SwmAuthorInventoryRowV1, 'kaUal' | 'assertionVersion' | 'sealDigest' | 'shareOperationId'> {
  return { kaUal, assertionVersion, sealDigest, shareOperationId };
}

/** What an exact removal of one row came to, in the terms of the sweep. */
export function inventoryRowRemovalOutcomeV1({ status }: Readonly<{ status: string }>): FinalizedRowRemovalOutcomeV1 {
  switch (status) {
    case 'applied': return 'removed';
    case 'absent': return 'missing';
    case 'failed': return 'failed';
    default: throw new Error(`Unexpected inventory removal status: ${status}`);
  }
}

/** Look at the next expired rows of one inventory. Answers how many rows went. */
export async function sweepExpiredInventoryRowsV1(
  owner: object,
  /** One graph and author. */
  scope: string,
  /** The rows whose time is up by their own date, which costs no read. */
  due: readonly Row[],
  /** Removes those of a part that may go, all in one signed successor of the inventory. */
  removePart: (part: readonly Row[]) => Promise<number>,
  { atOnce = false, everyPart = false, now = Date.now }: Readonly<{
    /** Begin a new sweep although the hour of the last one is not over. */
    atOnce?: boolean;
    /** Go on after a part that has removed something. */
    everyPart?: boolean;
    now?: () => number;
  }> = {},
): Promise<number> {
  let sweeps = SWEEPS_V1.get(owner);
  if (sweeps === undefined) SWEEPS_V1.set(owner, sweeps = new Map());
  let sweep = sweeps.get(scope);
  if (sweep === undefined || (atOnce && sweep.finished) || now() - sweep.startedAtMs >= FULL_INVENTORY_SWEEP_INTERVAL_MS_V1) {
    // Nothing to look at: the hour starts with the first share whose time is up.
    if (due.length === 0) {
      sweeps.delete(scope);
      return 0;
    }
    sweep = { startedAtMs: now(), examined: new Set(), finished: false };
    sweeps.set(scope, sweep);
  }
  if (sweep.finished) return 0;
  const { examined } = sweep;
  const left = due.filter(({ kaUal }) => !examined.has(kaUal));
  let removed = 0;
  let offset = 0;
  for (; (everyPart || removed === 0) && offset < left.length; offset += PART_ROWS) {
    const part = left.slice(offset, offset + PART_ROWS);
    // A part that fails, because the store is busy, is looked at again by the next attempt.
    removed += await removePart(part);
    for (const { kaUal } of part) examined.add(kaUal);
  }
  if (offset >= left.length) {
    sweep.finished = true;
    examined.clear();
  }
  return removed;
}
