// SPDX-License-Identifier: Apache-2.0

/** Whether an update is the first one by a new owner of the asset, who doesn't take over the settings recorded for it. */
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { GraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';

/**
 * The settings in a record are those of the author of the recorded version. The
 * record usually names that author, but it loses the name when the version comes
 * once more through sync, while the settings stay. The chain knows the author
 * then. Only the author of the first version is certain without it: the UAL names
 * them. If the chain can't say, that address decides for a later version too.
 */
export async function isUpdateByNewOwner(
  chain: Pick<ChainAdapter, 'getKnowledgeAssetVersionAuthor'>,
  asset: Pick<GraphKnowledgeAssetScope, 'agentAddress'> & { readonly kaId: bigint },
  signer: string,
  recorded: { readonly authors: readonly string[]; readonly version?: bigint },
): Promise<boolean> {
  let authors = recorded.authors;
  if (authors.length === 0 && recorded.version !== undefined && recorded.version > 1n) {
    const author = await chain.getKnowledgeAssetVersionAuthor?.(asset.kaId, recorded.version).catch(() => undefined);
    if (author && BigInt(author) !== 0n) authors = [author];
  }
  if (authors.length === 0) authors = [asset.agentAddress];
  return !authors.some((author) => author.toLowerCase() === signer.toLowerCase());
}
