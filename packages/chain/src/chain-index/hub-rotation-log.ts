// SPDX-License-Identifier: Apache-2.0
import type { ethers } from 'ethers';
import { normalizeChainEventLogAddress, type ChainEventLogRow } from './chain-event-log.js';

/** The six Hub events. The old poller read four (`hub-rotation-poller.ts:189-195`). */
export const HUB_ROTATION_EVENT_NAMES = Object.freeze([
  'ContractChanged',
  'NewContract',
  'ContractRemoved',
  'AssetStorageChanged',
  'NewAssetStorage',
  'AssetStorageRemoved',
] as const);

export type HubRotationEventName = typeof HUB_ROTATION_EVENT_NAMES[number];

export interface HubRotationEvent {
  readonly name: HubRotationEventName;
  readonly contractName: string;
  /** Lowercased. The zero address for the two `…Removed` events. */
  readonly contractAddress: string;
  readonly assetStorage: boolean;
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly logIndex: number;
}

export function hubRotationDecoder(contractInterface: ethers.Interface) {
  const topicByName = new Map<string, HubRotationEventName>();
  const topic0 = HUB_ROTATION_EVENT_NAMES.map((name) => {
    const fragment = contractInterface.getEvent(name);
    if (fragment === null) throw new Error(`Hub ABI is missing rotation event ${name}`);
    topicByName.set(fragment.topicHash.toLowerCase(), name);
    return fragment.topicHash.toLowerCase();
  });
  return { topic0, decode: (row: Parameters<typeof decodeHubRotationLog>[2]) =>
    decodeHubRotationLog(contractInterface, topicByName, row) };
}

function decodeHubRotationLog(
  contractInterface: ethers.Interface,
  topicByName: ReadonlyMap<string, HubRotationEventName>,
  row: Pick<ChainEventLogRow, 'topics' | 'data' | 'blockNumber' | 'blockHash' | 'logIndex'>,
): HubRotationEvent {
  const topic0 = row.topics[0]?.toLowerCase() ?? '';
  const name = topicByName.get(topic0);
  if (name === undefined) throw new Error('Hub returned an unknown rotation event');
  const parsed = contractInterface.parseLog({ topics: [...row.topics], data: row.data });
  if (parsed === null) throw new Error('Hub rotation event could not be decoded');
  const contractName = parsed.args.contractName ?? parsed.args[0];
  if (typeof contractName !== 'string' || contractName.length === 0) {
    throw new Error('Hub rotation event carries no contract name');
  }
  // `…Changed`/`New…` name the new address as arg 1; `…Removed` names the one
  // being dropped. Both are arg 1, so one read covers all six.
  const rawAddress = parsed.args.newContractAddress
    ?? parsed.args.contractAddress
    ?? parsed.args[1];
  const contractAddress = normalizeChainEventLogAddress(String(rawAddress));
  if (contractAddress === undefined) {
    throw new Error('Hub rotation event carries an invalid contract address');
  }
  return Object.freeze({
    name,
    contractName,
    contractAddress,
    assetStorage: name.startsWith('AssetStorage') || name === 'NewAssetStorage',
    blockNumber: row.blockNumber,
    blockHash: row.blockHash,
    logIndex: row.logIndex,
  });
}
