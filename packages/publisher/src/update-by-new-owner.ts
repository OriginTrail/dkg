// SPDX-License-Identifier: Apache-2.0

/** Whether an update is the first one by a new owner of the asset, who doesn't take over the settings recorded for it. */
import { ChainRpcTransportError, isChainRpcTransportError, type ChainAdapter } from '@origintrail-official/dkg-chain';
import type { GraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { readKnowledgeAssetControlsVersion } from './metadata.js';

interface RecordedAsset extends Pick<GraphKnowledgeAssetScope, 'agentAddress' | 'ual'> {
  readonly kaId: bigint;
  readonly metaGraph: string;
  /** Who signed the recorded version, as far as the record names them. */
  readonly authors: readonly string[];
}
type VersionAuthors = Pick<ChainAdapter, 'getKnowledgeAssetVersionAuthor'>;

/**
 * A record usually names the author of its version, and the settings are theirs.
 * It loses the name when the version comes once more through sync. The settings
 * are then those of a local entry, which may belong to an older version, so the
 * author of that version counts. The UAL names the author of the first version;
 * for a later one the chain is asked. If it doesn't answer, this throws an error
 * that tells the caller to try again. A chain adapter that has no such question goes
 * by the UAL.
 */
export async function isUpdateByNewOwner(
  chain: VersionAuthors, store: TripleStore, asset: RecordedAsset, signer: string,
): Promise<boolean> {
  let authors = asset.authors;
  if (authors.length === 0) {
    const version = chain.getKnowledgeAssetVersionAuthor === undefined
      ? undefined : await readKnowledgeAssetControlsVersion(store, asset.metaGraph, asset.ual);
    authors = [version === undefined || version <= 1n ? asset.agentAddress : await readVersionAuthor(chain, asset, version)];
  }
  return !authors.some((author) => author.toLowerCase() === signer.toLowerCase());
}

/** The same for an update that the chain has accepted already, and for a share. If the chain can't say, no settings are taken over. */
export async function isReceivedUpdateByNewOwner(
  chain: VersionAuthors, store: TripleStore, asset: RecordedAsset, signer: string, warn: (message: string) => void,
): Promise<boolean> {
  try {
    return await isUpdateByNewOwner(chain, store, asset, signer);
  } catch (error) {
    if (!isChainRpcTransportError(error)) throw error;
    warn(`The new version of ${asset.ual} starts with the default access settings: the chain did not say whose the recorded ones are (${error.code})`);
    return true;
  }
}

/** The zero address for a version on which the chain names nobody. That is no signer, so its settings go to nobody. */
async function readVersionAuthor(chain: VersionAuthors, { kaId, ual }: RecordedAsset, version: bigint): Promise<string> {
  try {
    return await chain.getKnowledgeAssetVersionAuthor!(kaId, version);
  } catch (error) {
    if (isChainRpcTransportError(error)) throw error;
    throw new ChainRpcTransportError(
      'RPC_ENDPOINTS_EXHAUSTED', `the chain did not say who signed version ${version} of ${ual}`, { cause: error },
    );
  }
}
