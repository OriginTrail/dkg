// SPDX-License-Identifier: Apache-2.0
import { computeUpdateACKDigest } from '@origintrail-official/dkg-core';
import type { V10UpdateKAParams } from './chain-adapter.js';

/** The Hub can replace bindings while an update awaits RPC or a wallet turn.
 * A new generation needs a fresh resolution before it can be signed. */
export function beginUpdateBindingSession(generation: () => number) {
  const captured = generation();
  return {
    assertCurrent(): void {
      if (generation() !== captured) {
        throw new Error('Hub bindings changed while preparing the update. Resolve the update again.');
      }
    },
  };
}

type UpdateInputs = Pick<V10UpdateKAParams, 'kaId' | 'newMerkleRoot' | 'newByteSize' | 'newMerkleLeafCount'
  | 'burnTokenIds' | 'newCatalogRoot' | 'newCatalogLeafCount'> & { mintAmount?: bigint | number };

/** Inline ACKs bind the values already resolved by this write. This step
 * cannot consult the adapter or fetch another graph, root count or price. */
export function resolvedUpdateAckDigest(
  session: ReturnType<typeof beginUpdateBindingSession>,
  params: UpdateInputs,
  fields: {
    evmChainId: bigint; kav10Address: string; contextGraphId: bigint;
    preUpdateMerkleRootCount: bigint; newTokenAmount: bigint;
  },
): Uint8Array {
  session.assertCurrent();
  return computeUpdateACKDigest(
    fields.evmChainId, fields.kav10Address, fields.contextGraphId, params.kaId,
    fields.preUpdateMerkleRootCount, params.newMerkleRoot, params.newByteSize,
    fields.newTokenAmount, BigInt(params.mintAmount ?? 0), params.burnTokenIds ?? [],
    BigInt(params.newMerkleLeafCount ?? 0), params.newCatalogRoot, BigInt(params.newCatalogLeafCount ?? 0),
  );
}
