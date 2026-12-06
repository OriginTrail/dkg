import * as fs from 'fs';

import { Interface, MaxUint256, getAddress } from 'ethers';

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
  const ids = raw.contextGraphIds ?? [];
  const publishers = raw.publishers ?? [];
  if (!Array.isArray(ids) || !Array.isArray(publishers) || ids.length !== publishers.length) {
    throw new Error(`OT-RFC-76: ${file} needs contextGraphIds and publishers of equal length`);
  }
  return {
    contextGraphIds: ids.map((id) => BigInt(String(id))),
    publishers: publishers.map((p) => getAddress(String(p))),
  };
}

/**
 * The forwarded calls of the OT-RFC-76 switch, in order: list every existing
 * curated graph's owner and roster (the facade clamps the range to the latest
 * graph id when the Hub transaction runs, so graphs created after the deploy
 * run are covered too), add the audited extras, then close the fill for good.
 */
export function existingGraphFillCalls(contextGraphsAbi: readonly unknown[], extras?: ExtraPublishers): string[] {
  const iface = new Interface(contextGraphsAbi as never);
  const calls = [iface.encodeFunctionData('fillExistingGraphPublishers', [1, MaxUint256])];
  if (extras && extras.contextGraphIds.length > 0) {
    calls.push(iface.encodeFunctionData('addExistingGraphPublishers', [extras.contextGraphIds, extras.publishers]));
  }
  calls.push(iface.encodeFunctionData('closeExistingGraphFill'));
  return calls;
}
