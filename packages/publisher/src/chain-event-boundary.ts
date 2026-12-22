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

/** The collection-update lane binds legacy evidence and replay identity once. */
export function prepareCollectionUpdateEvent(incoming: ChainEvent): { readonly event: NormalizedCollectionUpdateEvent; readonly replayKey: string } {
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
  const metadata = event.updateIdentity;
  return { event, replayKey: [
    event.type,
    metadata.blockNumber,
    metadata.blockHash,
    metadata.logIndex,
    metadata.txHash,
    data.batchId,
    data.merkleRoot,
  ].map((part) => String(part ?? '')).join('\0') };
}

export interface PreparedRegistration {
  readonly contextGraphId: string;
  readonly kaId: bigint;
  readonly blockHash?: string;
  readonly blockNumber: number;
  readonly txHash: string;
  readonly txIndex?: number;
}

/** Bind a callback and replay identity to the same registration, including its fork. */
export function prepareRegistrationEvent(event: ChainEvent) {
  const { blockNumber, data } = event;
  const { blockHash, logIndex, txIndex } = data;
  const registration: PreparedRegistration = {
    blockNumber,
    ...(typeof blockHash === 'string' && blockHash ? { blockHash: blockHash.toLowerCase() } : {}),
    contextGraphId: String(data.contextGraphId ?? ''),
    kaId: BigInt(String(data.kaId ?? '0')),
    txHash: String(data.txHash ?? ''),
    txIndex: typeof txIndex === 'number' && Number.isFinite(txIndex) && txIndex >= 0 ? txIndex : undefined,
  };
  const replayKey = JSON.stringify([blockNumber, typeof blockHash === 'string' ? blockHash.toLowerCase() : null,
    registration.txHash.toLowerCase(), typeof logIndex === 'number' ? logIndex : null,
    registration.contextGraphId, registration.kaId.toString()]);
  return { event, registration, replayKey };
}
