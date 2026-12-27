// SPDX-License-Identifier: Apache-2.0

import { ethers } from 'ethers';
import type { ChainEventLogRow } from '../../src/chain-index/chain-event-log.js';
import { loadAbi } from '../../src/evm-adapter-abi.js';

/** The shipped ABI, for registering `ContextGraphStorage` with a decoder registry. */
export const contextGraphStorageInterface = new ethers.Interface(loadAbi('ContextGraphStorage'));

const blockHash = (seed: number): string => `0x${seed.toString(16).padStart(2, '0').repeat(32)}`;

/**
 * One settled `ContextGraphStorage` event as the log stores it. Also used by
 * node-store's read-plan test, so that package needs no ethers of its own.
 */
export function contextGraphStorageRow(
  address: string,
  blockNumber: number,
  name: string,
  args: readonly unknown[],
): ChainEventLogRow {
  const encoded = contextGraphStorageInterface
    .encodeEventLog(contextGraphStorageInterface.getEvent(name)!, args);
  return {
    blockNumber,
    blockHash: blockHash(blockNumber),
    logIndex: 0,
    transactionHash: blockHash(0xaa),
    address,
    topics: encoded.topics.map((topic) => topic.toLowerCase()),
    data: encoded.data,
    settled: true,
  };
}

export function contextGraphCreatedRow(
  address: string,
  blockNumber: number,
  contextGraphId: bigint,
): ChainEventLogRow {
  return contextGraphStorageRow(address, blockNumber, 'ContextGraphCreated', [
    contextGraphId,
    `0x${'11'.repeat(20)}`,
    `0x${'22'.repeat(32)}`,
    [`0x${'11'.repeat(20)}`],
    `0x${'33'.repeat(32)}`,
    1,
    0,
    `0x${'44'.repeat(20)}`,
    7n,
  ]);
}
