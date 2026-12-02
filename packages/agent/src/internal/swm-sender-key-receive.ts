// SPDX-License-Identifier: Apache-2.0
import { decryptSwmSenderKeyMessage, ratchetSwmSenderChainKey, uint64ForProto, type SwmSenderKeyMessageMsg } from '@origintrail-official/dkg-core';
import type { LocalSwmSenderKeyReceiveState } from '../dkg-agent-types.js';
import { withKeyedLocks, type WorkspaceSenderKeyReceiveReceipt } from '@origintrail-official/dkg-publisher';

const receiveLocks = new WeakMap<object, Map<string, Promise<void>>>();
export function withSwmSenderKeyReceiveLock<T>(owner: object, key: string, run: () => Promise<T>): Promise<T> {
  let locks = receiveLocks.get(owner);
  if (!locks) { locks = new Map(); receiveLocks.set(owner, locks); }
  return withKeyedLocks(locks, [key], run);
}

/** Hold only this epoch until its authenticated message is accepted or refused. */
export function prepareSwmSenderKeyReceive<T>(
  owner: object, key: string,
  prepare: () => Promise<{ plaintext: Uint8Array; state: T }>,
  commit: (state: T) => Promise<void>,
): Promise<WorkspaceSenderKeyReceiveReceipt> {
  return new Promise((resolve, reject) => {
    let decide!: (accepted: boolean) => void;
    const decision = new Promise<boolean>(accept => { decide = accept; });
    const completion = withSwmSenderKeyReceiveLock(owner, key, async () => {
      const prepared = await prepare();
      resolve({
        plaintext: prepared.plaintext,
        settle: accepted => { decide(accepted); return completion; },
      });
      if (await decision) await commit(prepared.state);
    });
    // Before delivery this rejects prepare; after delivery settle observes it.
    void completion.catch(reject);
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
  while (state.skippedChainKeys.size > cacheLimit) {
    const oldest = [...state.skippedChainKeys.keys()].sort((a, b) => a - b)[0];
    state.skippedChainKeys.delete(oldest);
  }
  return decrypted;
}
