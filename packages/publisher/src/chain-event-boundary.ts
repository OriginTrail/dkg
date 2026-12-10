import { ethers } from 'ethers';
import {
  normalizeKnowledgeAssetUpdateIdentity,
  type ChainEvent,
  type KnowledgeAssetUpdateIdentity,
} from '@origintrail-official/dkg-chain';

export type NormalizedCollectionUpdateEvent = ChainEvent & {
  readonly type: 'KnowledgeAssetUpdated';
  readonly updateIdentity: KnowledgeAssetUpdateIdentity;
};

function isNormalizedCollectionUpdateEvent(event: ChainEvent): event is NormalizedCollectionUpdateEvent {
  return event.type === 'KnowledgeAssetUpdated' && event.updateIdentity !== undefined;
}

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
export function prepareCollectionUpdateEvent(incoming: ChainEvent): { readonly event: NormalizedCollectionUpdateEvent; readonly replayKey: string; readonly payload: OwnedCollectionUpdatePayload } {
  let event: NormalizedCollectionUpdateEvent;
  if (isNormalizedCollectionUpdateEvent(incoming)) {
    event = incoming;
  } else {
    if (incoming.type !== 'KnowledgeAssetUpdated') {
      throw new TypeError('Update event requires a normalized identity');
    }
    event = { ...incoming, type: 'KnowledgeAssetUpdated', updateIdentity: normalizeKnowledgeAssetUpdateIdentity({
      blockNumber: incoming.blockNumber, txHash: incoming.data.txHash,
      logIndex: incoming.data.logIndex, blockHash: incoming.data.blockHash,
    }) };
  }
  const data = event.data;
  const metadata = Object.freeze({ ...event.updateIdentity });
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
  return { event, replayKey, payload: Object.freeze({ blockNumber: event.blockNumber, batchId, merkleRoot, eventIdentity: metadata, replayKey }) };
}
