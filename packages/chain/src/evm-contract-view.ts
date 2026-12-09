// SPDX-License-Identifier: Apache-2.0
import type { Contract } from 'ethers';

/** One bound ABI view: its diagnostic name does not decide how it may execute. */
export interface ContractViewDescriptor {
  readonly contract: Contract;
  readonly method: string;
  readonly label: string;
  readonly batchable: boolean;
}

/** Caller-independent storage views approved for background Multicall execution. */
export const BATCHABLE_CONTRACT_VIEWS = Object.freeze({
  kaToContextGraph: Object.freeze({ method: 'kaToContextGraph', label: 'cgStorage.kaToContextGraph', batchable: true }),
  getContextGraphKaAt: Object.freeze({ method: 'getContextGraphKaAt', label: 'cgStorage.getContextGraphKaAt', batchable: true }),
  getContextGraphKaCount: Object.freeze({ method: 'getContextGraphKaCount', label: 'cgStorage.getContextGraphKaCount', batchable: true }),
  getLatestMerkleRoot: Object.freeze({ method: 'getLatestMerkleRoot', label: 'kas.getLatestMerkleRoot', batchable: true }),
  getKnowledgeAssetUpdateContext: Object.freeze({ method: 'getKnowledgeAssetUpdateContext', label: 'kas.getKnowledgeAssetUpdateContext', batchable: true }),
  getLatestMerkleRootPublisher: Object.freeze({ method: 'getLatestMerkleRootPublisher', label: 'kas.getLatestMerkleRootPublisher', batchable: true }),
  getLatestMerkleRootAuthor: Object.freeze({ method: 'getLatestMerkleRootAuthor', label: 'kas.getLatestMerkleRootAuthor', batchable: true }),
});
