// SPDX-License-Identifier: Apache-2.0

/**
 * Shares of an author that can't go on the author's signed list: the seal or the content is gone or
 * damaged on this node, another version of the asset is listed or published already, or one asset is
 * larger than a list may carry. Such a share is left out and the others are listed. A row that is on
 * the list stays as it was signed, because members drop their copy of an asset that leaves it.
 *
 * Only an answer that shows the damage counts. A store that is busy, slow or down has given no
 * answer, and neither has one that failed in a way not named here: then nothing is left out, and the
 * whole attempt fails and is repeated.
 */
import { createOperationContext, type OperationContext, type SwmAuthorInventoryRowV1 } from '@origintrail-official/dkg-core';
import {
  KnowledgeAssetOperationPublicSnapshotNotFoundError,
  WorkspaceSnapshotIntegrityError,
  isKnowledgeAssetWorkspaceHeadCorruptError,
} from '@origintrail-official/dkg-publisher';
import { ExactGraphReadError } from '@origintrail-official/dkg-storage';

import { catalogRepairDiagnosticV1 } from '../rfc64/catalog-repair-diagnostics-v1.js';
import type { PreparedRfc64SwmInventoryCatalogTargetV1 } from '../rfc64/swm-inventory-catalog-reconciler-v1.js';

export type UnlistableReasonV1 = 'seal' | 'content' | 'version-conflict' | 'too-large' | 'invalid';

export interface UnlistableShareV1 {
  readonly kaUal: string;
  readonly reason: UnlistableReasonV1;
}

const SHARE_AGAIN = 'Share the asset again under the same name.';
/** What the author can do, for the log. */
const HELP_V1: Readonly<Record<UnlistableReasonV1, string>> = Object.freeze({
  seal: `Its author seal is gone or damaged on this node. ${SHARE_AGAIN}`,
  content: `Its shared content is gone or damaged on this node. ${SHARE_AGAIN}`,
  'version-conflict': 'The list or the published record has another version of this asset. '
    + 'Make the change on that version, and share the asset again.',
  'too-large': 'One asset on a list may have 8 MiB. Share its content as several smaller assets.',
  invalid: `Its seal or content does not pass the checks of a list. ${SHARE_AGAIN}`,
});

function chainOf(failure: unknown): readonly unknown[] {
  const chain: unknown[] = [];
  for (let current = failure; current instanceof Error && chain.length < 8 && !chain.includes(current); current = current.cause) {
    chain.push(current);
  }
  return chain;
}

/** Why a read of one share failed when the share itself is the reason, else undefined. */
export function shareFaultV1(failure: unknown): UnlistableReasonV1 | undefined {
  const { kind, stage } = catalogRepairDiagnosticV1(failure);
  const chain = chainOf(failure);
  // The store answered with something else than was asked for: that says nothing about the share.
  if (chain.some((cause) => cause instanceof ExactGraphReadError && cause.code === 'INVALID_QUERY_RESULT')) return undefined;
  const damaged = kind === 'integrity' || (kind === 'unknown' && (
    // The content was read, and only what it says is looked at in this stage.
    stage === 'projection_validation'
    || chain.some((cause) => cause instanceof KnowledgeAssetOperationPublicSnapshotNotFoundError
      || cause instanceof WorkspaceSnapshotIntegrityError || isKnowledgeAssetWorkspaceHeadCorruptError(cause))
  ));
  return damaged ? stage === 'seal' ? 'seal' : 'content' : undefined;
}

/**
 * A share that is being replaced can't be read for a moment. It is named in the log when it still
 * can't be listed after this long.
 */
export const UNLISTABLE_SHARE_NAMED_AFTER_MS_V1 = 30_000;
/** Lines in the log for one attempt; the next one goes on with the others. */
export const UNLISTABLE_SHARES_NAMED_AT_ONCE_V1 = 20;

/** When a list that left shares out or waiting is tried again without a change by its author. */
export interface UnlistableRecheckV1 {
  readonly atMs: number;
  readonly delayMs: number;
  readonly inventoryHead: string;
}

/** After a minute, then after twice the time as before, up to an hour, while the author changes nothing. */
export function nextUnlistableRecheckV1(
  before: UnlistableRecheckV1 | undefined,
  inventoryHead: string,
  sharesNotListed: number,
  now = Date.now(),
): UnlistableRecheckV1 | undefined {
  if (sharesNotListed === 0) return undefined;
  const delayMs = before?.inventoryHead === inventoryHead ? Math.min(before.delayMs * 2, 3_600_000) : 60_000;
  return { atMs: now + delayMs, delayMs, inventoryHead };
}

interface KnownShareV1 extends UnlistableShareV1 {
  readonly sealDigest: string;
  readonly sinceMs: number;
  named: boolean;
}

const KNOWN_V1 = new WeakMap<object, Map<string, ReadonlyMap<string, KnownShareV1>>>();

/** The shares of one graph and author that the last attempts could not list. */
export function unlistableSharesV1(owner: object, scope: string): ReadonlySet<string> {
  return new Set(KNOWN_V1.get(owner)?.get(scope)?.keys());
}

type LogV1 = Readonly<Record<'info' | 'warn', (ctx: OperationContext, message: string) => void>>;

/** What an attempt did not list; each is absent when there is nothing to say. */
export interface UnlistedCountsV1 {
  /** Shares a full catalog has no room for yet. */
  readonly waitingShares?: number;
  /** Some of them wait because the assets of one version have too many bytes together. */
  readonly waitingForBytes?: true;
  /** Shares that can't be listed as they are. They are tried again. */
  readonly unlistableShares?: number;
}

/** An attempt is through: which assets are listed, and how many shares are not, by why. */
export function settleUnlistableSharesV1(
  owner: object,
  scope: string,
  input: Readonly<{
    contextGraphId: string;
    authorAddress: string;
    rows: readonly Readonly<SwmAuthorInventoryRowV1>[];
    prepared: Pick<PreparedRfc64SwmInventoryCatalogTargetV1, 'assets' | 'waiting' | 'damaged'>;
    leftOut?: Readonly<{ refused: readonly UnlistableShareV1[]; noRoom: readonly string[] }>;
    log: LogV1;
  }>,
): UnlistedCountsV1 & Readonly<{ listed: readonly Readonly<{ kaUal: string; assertionVersion: string }>[] }> {
  const { prepared, leftOut } = input;
  const untried = new Set([...prepared.waiting, ...leftOut?.noRoom ?? []]);
  const unlistable: readonly UnlistableShareV1[] = [...leftOut?.refused ?? [],
    ...prepared.damaged.map(({ row, failure }) => ({ kaUal: row.kaUal, reason: shareFaultV1(failure) ?? 'content' }))];
  noteUnlistableSharesV1(owner, scope, { ...input, leftOut: unlistable, untried });
  const notListed = new Set([...untried, ...unlistable.map(({ kaUal }) => kaUal)]);
  return {
    listed: prepared.assets.flatMap(({ seal: { kaUal, assertionVersion } }) => (
      notListed.has(kaUal) ? [] : [Object.freeze({ kaUal, assertionVersion })])),
    ...(untried.size > 0 && { waitingShares: untried.size }),
    ...((leftOut?.noRoom.length ?? 0) > 0 && { waitingForBytes: true as const }),
    ...(unlistable.length > 0 && { unlistableShares: unlistable.length }),
  };
}

/** Remember what an attempt left out, and say so once a share. */
export function noteUnlistableSharesV1(
  owner: object,
  scope: string,
  input: Readonly<{
    contextGraphId: string;
    authorAddress: string;
    /** The rows of the inventory the attempt worked on. */
    rows: readonly Readonly<SwmAuthorInventoryRowV1>[];
    leftOut: readonly UnlistableShareV1[];
    /** Shares the attempt did not come to, because the list is full. */
    untried: ReadonlySet<string>;
    log: LogV1;
    now?: number;
  }>,
): void {
  const before = KNOWN_V1.get(owner)?.get(scope);
  if (input.leftOut.length === 0 && before === undefined) return;
  const { contextGraphId, authorAddress, now = Date.now() } = input;
  const reasons = new Map(input.leftOut.map(({ kaUal, reason }) => [kaUal, reason]));
  const known = new Map<string, KnownShareV1>();
  let lines = 0;
  for (const { kaUal, sealDigest, assertionCoordinate } of input.rows) {
    const earlier = before?.get(kaUal);
    const same = earlier?.sealDigest === sealDigest ? earlier : undefined;
    const reason = reasons.get(kaUal) ?? (input.untried.has(kaUal) ? same?.reason : undefined);
    const say = (level: 'info' | 'warn', event: string, more: object) => input.log[level](createOperationContext('system'),
      JSON.stringify({ event, contextGraphId, authorAddress, kaUal, name: assertionCoordinate, ...more }));
    if (reason === undefined) {
      if (earlier?.named === true) say('info', 'catalog_share_listed_again', {});
      continue;
    }
    const share: KnownShareV1 = { kaUal, reason, sealDigest, sinceMs: same?.sinceMs ?? now, named: same?.named ?? false };
    if (!share.named && now - share.sinceMs >= UNLISTABLE_SHARE_NAMED_AFTER_MS_V1 && lines < UNLISTABLE_SHARES_NAMED_AT_ONCE_V1) {
      lines += 1;
      share.named = true;
      say('warn', 'catalog_share_left_out', { reason, help: HELP_V1[reason] });
    }
    known.set(kaUal, share);
  }
  const scopes = KNOWN_V1.get(owner) ?? new Map<string, ReadonlyMap<string, KnownShareV1>>();
  KNOWN_V1.set(owner, scopes);
  if (known.size === 0) scopes.delete(scope);
  else scopes.set(scope, known);
}
