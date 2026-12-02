// SPDX-License-Identifier: Apache-2.0
import { decryptSwmSenderKeyMessage, ratchetSwmSenderChainKey, uint64ForProto, type SwmSenderKeyMessageMsg } from '@origintrail-official/dkg-core';
import type { LocalSwmSenderKeyReceiveState } from '../dkg-agent-types.js';
import { withKeyedLocks, type SharedMemoryApplyOutcome } from '@origintrail-official/dkg-publisher';

const receiveLocks = new WeakMap<object, Map<string, Promise<void>>>();
export function withSwmSenderKeyReceiveLock<T>(owner: object, key: string, run: () => Promise<T>): Promise<T> {
  let locks = receiveLocks.get(owner);
  if (!locks) { locks = new Map(); receiveLocks.set(owner, locks); }
  return withKeyedLocks(locks, [key], run);
}

/** Keep receive ownership lexical through authentication, application and persistence. */
export function receiveSwmSenderKey<T extends { next: LocalSwmSenderKeyReceiveState }>(
  owner: object, key: string, messageIndex: number, cacheLimit: number,
  prepare: () => Promise<{ plaintext: Uint8Array; state: T }>,
  apply: (plaintext: Uint8Array) => Promise<SharedMemoryApplyOutcome>,
  commit: (state: T) => Promise<void>,
): Promise<SharedMemoryApplyOutcome> {
  return withSwmSenderKeyReceiveLock(owner, key, async () => {
    const prepared = await prepare();
    let outcome: SharedMemoryApplyOutcome | undefined;
    try { return outcome = await apply(prepared.plaintext); }
    finally {
      // Authenticated keys stay retryable unless application accepts or rejects
      // them terminally. Throws retain the key too; every outcome advances the
      // chain and persists one bounded candidate through the same boundary.
      const keys = prepared.state.next.skippedChainKeys;
      if (outcome && (outcome.applied || !outcome.retryable)) keys.delete(messageIndex);
      while (keys.size > cacheLimit) keys.delete(Math.min(...keys.keys()));
      await commit(prepared.state);
    }
  });
}

/** Mutates only the caller's isolated candidate, never the live receive state. */
export async function decryptSwmSenderKeyCandidate(
  message: SwmSenderKeyMessageMsg, state: LocalSwmSenderKeyReceiveState, cacheLimit: number,
): Promise<Awaited<ReturnType<typeof decryptSwmSenderKeyMessage>>> {
  const messageIndex = uint64ForProto(message.messageIndex);
  let chainKey = state.skippedChainKeys.get(messageIndex);
  let usedSkippedKey = false;
  if (chainKey) {
    usedSkippedKey = true;
  } else {
    if (messageIndex < state.nextMessageIndex) {
      const reason = `Sender Key replay rejected for index ${messageIndex}`;
      throw new Error(reason);
    }
    const gap = messageIndex - state.nextMessageIndex;
    if (gap > cacheLimit) {
      const reason = `Sender Key message gap ${gap} exceeds skipped-message cache limit`;
      throw new Error(reason);
    }
    chainKey = state.chainKey;
    for (let index = state.nextMessageIndex; index < messageIndex; index++) {
      state.skippedChainKeys.set(index, chainKey);
      chainKey = ratchetSwmSenderChainKey(chainKey);
    }
  }

  const decrypted = await decryptSwmSenderKeyMessage({
    chainKey, message, senderSigningPublicKey: state.senderSigningPublicKey,
  });

  if (!usedSkippedKey) {
    state.chainKey = decrypted.nextChainKey;
    state.nextMessageIndex = messageIndex + 1;
  }
  state.skippedChainKeys.set(messageIndex, chainKey);
  return decrypted;
}
