import { ethers } from 'ethers';
import {
  normalizeKnowledgeAssetUpdateIdentity,
  type ChainEvent,
  type KnowledgeAssetUpdateIdentity,
} from '@origintrail-official/dkg-chain';

export interface OwnedCollectionUpdatePayload {
  readonly blockNumber: number;
  readonly batchId: bigint;
  readonly merkleRoot: Uint8Array;
  readonly eventIdentity: KnowledgeAssetUpdateIdentity;
  readonly replayKey: string;
}

export function chainEventReplayIdentity(event: ChainEvent): string {
  const data = event.data;
  return [event.type, event.blockNumber, data.blockHash, data.logIndex, data.txHash, data.batchId, data.merkleRoot]
    .map(part => String(part ?? '')).join('\0');
}

/** Normalize and take ownership once, before delayed delivery enters the queue. */
export function prepareCollectionUpdateEvent(event: ChainEvent): OwnedCollectionUpdatePayload {
  if (event.type !== 'KnowledgeAssetUpdated') throw new TypeError('Update event requires a normalized identity');
  const data = event.data;
  const metadata = Object.freeze({ ...(event.updateIdentity ?? normalizeKnowledgeAssetUpdateIdentity({
    blockNumber: event.blockNumber, txHash: data.txHash, logIndex: data.logIndex, blockHash: data.blockHash,
  })) });
  if (!Number.isSafeInteger(event.blockNumber) || event.blockNumber < 0) throw new Error('Collection update requires a safe block number');
  const merkleRoot = typeof data.merkleRoot === 'string' ? ethers.getBytes(data.merkleRoot) : new Uint8Array(data.merkleRoot as Uint8Array);
  const batchId = BigInt(data.batchId as string ?? '0');
  const replayKey = [
    event.type,
    metadata.blockNumber,
    metadata.blockHash,
    metadata.logIndex,
    metadata.txHash,
    data.batchId,
    data.merkleRoot,
  ].map((part) => String(part ?? '')).join('\0');
  return Object.freeze({ blockNumber: event.blockNumber, batchId, merkleRoot, eventIdentity: metadata, replayKey });
}
