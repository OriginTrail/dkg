// SPDX-License-Identifier: Apache-2.0

/**
 * The graph id as it sits in `topic1`.
 *
 * The SAME encoding the tick stores (lowercase, zero-padded to 32 bytes) and
 * the same one `eth_getLogs` uses, because the store filters topics with a
 * plain `IN (…)` and nothing folds case on either side.
 */
export function contextGraphIdTopic(contextGraphId: bigint): string {
  return `0x${contextGraphId.toString(16).padStart(64, '0')}`;
}

export const UINT256_LIMIT = 1n << 256n;

/**
 * The KA id as it sits in `topic2` of `KnowledgeAssetRegisteredToContextGraph`
 * (`uint256 indexed contextGraphId, uint256 indexed kaId`), in the same
 * lowercase, zero-padded encoding as {@link contextGraphIdTopic}.
 *
 * `undefined` for an id no uint256 topic can carry: no registration can name
 * it, so the unfiltered fold could never have bound it either.
 */
export function kaIdTopic(kaId: bigint): string | undefined {
  if (kaId < 0n || kaId >= UINT256_LIMIT) return undefined;
  return `0x${kaId.toString(16).padStart(64, '0')}`;
}
