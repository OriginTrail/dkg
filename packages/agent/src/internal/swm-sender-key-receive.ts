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
export function receiveSwmSenderKey<T>(
  owner: object, key: string,
  prepare: () => Promise<{ plaintext: Uint8Array; state: T; retainForRetry: () => void }>,
  apply: (plaintext: Uint8Array) => Promise<SharedMemoryApplyOutcome>,
  commit: (state: T) => Promise<void>,
): Promise<SharedMemoryApplyOutcome> {
  return withSwmSenderKeyReceiveLock(owner, key, async () => {
    const prepared = await prepare();
    let outcome: SharedMemoryApplyOutcome;
    try { outcome = await apply(prepared.plaintext); }
    catch (error) {
      prepared.retainForRetry();
      await commit(prepared.state);
      throw error;
    }
    // Authentication advances the chain even during a long application outage.
    // Keep this message's key in the bounded skipped/retry window until accepted.
    if (!outcome.applied && outcome.retryable) prepared.retainForRetry();
    await commit(prepared.state);
    return outcome;
  });
}

/** Mutates only the caller's isolated candidate, never the live receive state. */
export async function decryptSwmSenderKeyCandidate(
  message: SwmSenderKeyMessageMsg, state: LocalSwmSenderKeyReceiveState, cacheLimit: number,
): Promise<Awaited<ReturnType<typeof decryptSwmSenderKeyMessage>> & { retainForRetry: () => void }> {
  const messageIndex = uint64ForProto(message.messageIndex);
  let chainKey = state.skippedChainKeys.get(messageIndex);
  let usedSkippedKey = false;
  if (chainKey) {
    usedSkippedKey = true;
    state.skippedChainKeys.delete(messageIndex);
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
  const prune = () => {
    while (state.skippedChainKeys.size > cacheLimit) {
      const oldest = [...state.skippedChainKeys.keys()].sort((a, b) => a - b)[0];
      state.skippedChainKeys.delete(oldest);
    }
  };
  prune();
  return { ...decrypted, retainForRetry: () => {
    state.skippedChainKeys.set(messageIndex, chainKey);
    prune();
  } };
}
