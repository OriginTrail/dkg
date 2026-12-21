import * as fs from 'fs';
import * as path from 'path';

import { Interface, MaxUint256, ZeroAddress, getAddress } from 'ethers';
import type { HardhatRuntimeEnvironment } from 'hardhat/types';

/**
 * OT-RFC-76 audited extras: authors to list on existing graphs in the switch
 * transaction, beside each graph's owner and roster. Optional, per network:
 * `deployments/<network>_ot_rfc_76_extra_publishers.json` holding
 * `{ "contextGraphIds": ["23"], "publishers": ["0x…"] }` (pairs by position).
 */
export type ExtraPublishers = { contextGraphIds: bigint[]; publishers: string[] };

export function loadExtraPublishers(file: string): ExtraPublishers | undefined {
  if (!fs.existsSync(file)) return undefined;
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as {
    contextGraphIds?: unknown;
    publishers?: unknown;
  };
  const ids = raw?.contextGraphIds;
  const publishers = raw?.publishers;
  if (!Array.isArray(ids) || !Array.isArray(publishers) || ids.length !== publishers.length) {
    throw new Error(`OT-RFC-76: ${file} needs contextGraphIds and publishers of equal length`);
  }
  return {
    contextGraphIds: ids.map((id) => {
      if ((typeof id !== 'string' && !Number.isSafeInteger(id)) || !/^[1-9]\d*$/.test(String(id)) || BigInt(id) > MaxUint256) {
        throw new Error(`OT-RFC-76: invalid context graph id in ${file}: ${id}`);
      }
      return BigInt(id);
    }),
    publishers: publishers.map((p) => {
      const publisher = typeof p === 'string' ? getAddress(p) : ZeroAddress;
      if (publisher === ZeroAddress) {
        throw new Error(`OT-RFC-76: invalid publisher in ${file}: ${p}`);
      }
      return publisher;
    }),
  };
}

/** Preflight in 050a and build the same calls before deploying the facade in 051. */
export function publisherSwitchCalls(hre: HardhatRuntimeEnvironment): string[] {
  const file = path.join(hre.config.paths.deployments, `${hre.network.name}_ot_rfc_76_extra_publishers.json`);
  return existingGraphExtrasCalls(hre.helpers.getAbi('ContextGraphs'), loadExtraPublishers(file));
}

/**
 * The forwarded calls the OT-RFC-76 switch transaction (998) carries: only the
 * audited extras, when the network has any. Each extra first writes its
 * graph's own list (owner, then roster, up to the cap), so the work is bounded
 * by the extras file. Every other existing graph gets its list after the
 * switch, in bounded batches (`fillBatches`,
 * `scripts/fill-context-graph-publishers.ts`); until then the facade checks
 * its authors against that same list.
 */
export function existingGraphExtrasCalls(contextGraphsAbi: readonly unknown[], extras?: ExtraPublishers): string[] {
  if (!extras || extras.contextGraphIds.length === 0) return [];
  const iface = new Interface(contextGraphsAbi as never);
  return [iface.encodeFunctionData('addExistingGraphPublishers', [extras.contextGraphIds, extras.publishers])];
}

export type FillBatchOptions = {
  /** Most graphs without a list per transaction to try first. */
  batchSize: number;
  /** A batch whose estimate is above this is halved; one graph above it stops the run. */
  maxGas: bigint;
  /** Gas estimate of `fillExistingGraphPublishers(from, to)` as the Hub would run it. */
  estimate: (from: bigint, to: bigint) => Promise<bigint>;
  /** Send (or print) `fillExistingGraphPublishers(from, to)`. */
  send: (from: bigint, to: bigint, estimatedGas: bigint) => Promise<void>;
};

/**
 * Write the lists of the curated graphs still without one
 * (`fillExistingGraphPublishers(from, to)` ranges), each range covering at
 * most `batchSize` of them and estimated at most `maxGas`. A range whose
 * estimate is too high, or fails (a call over the block gas limit cannot be
 * estimated at all), is halved until it fits; a single graph is at most
 * `MAX_PUBLISHERS` entries, so it fits under a sane limit, and one whose
 * estimate fails stops the run with that error. A range may span ids that
 * need nothing (open graphs, graphs with a list): the facade skips them.
 * Returns the ranges in the order they were sent.
 */
export async function runFillBatches(
  pendingIds: readonly bigint[],
  opts: FillBatchOptions,
): Promise<[bigint, bigint][]> {
  if (!Number.isInteger(opts.batchSize) || opts.batchSize < 1) {
    throw new Error(`OT-RFC-76: the batch size must be a positive integer, got ${opts.batchSize}`);
  }
  const ids = [...new Set(pendingIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sent: [bigint, bigint][] = [];
  let size = opts.batchSize;
  for (let i = 0; i < ids.length; ) {
    const chunk = ids.slice(i, i + size);
    const from = chunk[0];
    const to = chunk[chunk.length - 1];
    let gas: bigint | undefined;
    try {
      gas = await opts.estimate(from, to);
    } catch (error) {
      if (chunk.length === 1) throw error;
    }
    if (gas === undefined || gas > opts.maxGas) {
      if (chunk.length === 1) {
        throw new Error(`OT-RFC-76: graph ${from} alone needs ${gas} gas, over the ${opts.maxGas} limit`);
      }
      size = Math.ceil(chunk.length / 2);
      continue;
    }
    await opts.send(from, to, gas);
    sent.push([from, to]);
    i += chunk.length;
  }
  return sent;
}
