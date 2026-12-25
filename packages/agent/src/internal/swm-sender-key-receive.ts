// SPDX-License-Identifier: Apache-2.0
import { decryptSwmSenderKeyMessage, ratchetSwmSenderChainKey, uint64ForProto, logKaLifecycleEvent, SWM_SENDER_KEY_MESSAGE_GAP_LIMIT, SWM_SENDER_KEY_SKIPPED_MESSAGE_CACHE_LIMIT, type OperationContext, type SwmSenderKeyMessageMsg } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { DKGAgentBase } from '../dkg-agent-base.js';
import type { DKGAgent } from '../dkg-agent.js';
import { swmReceiverStateKey } from '../dkg-agent-swm-state.js';
import type { LocalSwmSenderKeyReceiveState } from '../dkg-agent-types.js';
import { repeatedShareOutcome, withAppliedShare } from './swm-sender-key-applied-shares.js';
import { withoutSkippedMessage } from './swm-sender-key-skipped-runs.js';
import { withKeyedLocks, type SharedMemoryApplyOutcome } from '@origintrail-official/dkg-publisher';

const receiveLocks = new WeakMap<object, Map<string, Promise<void>>>();
export function withSwmSenderKeyReceiveLock<T>(owner: object, key: string, run: () => Promise<T>): Promise<T> {
  let locks = receiveLocks.get(owner);
  if (!locks) { locks = new Map(); receiveLocks.set(owner, locks); }
  return withKeyedLocks(locks, [key], run);
}

/** One receive owner from isolated authentication through application and durable publication. */
export class SwmSenderKeyReceiveMethods extends DKGAgentBase {
  async receiveWorkspacePayloadWithSenderKey(
    this: DKGAgent, message: SwmSenderKeyMessageMsg, contextGraphId: string, ctx: OperationContext,
    apply: (plaintext: Uint8Array) => Promise<SharedMemoryApplyOutcome>,
  ): Promise<SharedMemoryApplyOutcome> {
    await this.loadSwmSenderKeyState();
    const messageIndex = uint64ForProto(message.messageIndex);
    let senderAgentAddress = message.senderAgentAddress;
    if (message.contextGraphId !== contextGraphId) {
      const reason = `Sender Key message contextGraphId "${message.contextGraphId}" does not match envelope "${contextGraphId}"`;
      throw new Error(reason);
    }
    senderAgentAddress = ethers.getAddress(message.senderAgentAddress);
    const key = swmReceiverStateKey(contextGraphId, message.subGraphName, senderAgentAddress, message.epochId);
    return withSwmSenderKeyReceiveLock(this, key, async () => {
      const previous = this.swmSenderKeyReceiveStates.get(key);
      // Derivation and authentication mutate only an isolated candidate.
      const state = previous && { ...previous, skippedChainKeys: new Map(previous.skippedChainKeys) };
      if (!state) {
        const reason = `No local Sender Key state for ${senderAgentAddress} epoch ${message.epochId}`;
        this.log.warn(
          ctx,
          `SWM sender-key broadcast receive denied: reason=no-state senderAgent=${senderAgentAddress} ` +
          `contextGraph=${contextGraphId}${message.subGraphName ? `/${message.subGraphName}` : ''} ` +
          `epoch=${message.epochId} messageIndex=${messageIndex} membershipHash=${message.membershipHash}`,
        );
        throw new Error(reason);
      }
      if (state.membershipHash !== message.membershipHash) {
        const reason = `Sender Key membership hash mismatch for ${senderAgentAddress} epoch ${message.epochId}`;
        throw new Error(reason);
      }
      // A second copy of a share that was applied: its key is used up, and there is nothing left to do.
      const repeated = messageIndex < state.nextMessageIndex ? repeatedShareOutcome(state.appliedShares, message) : undefined;
      if (repeated) {
        this.log.debug(
          ctx,
          `SWM sender-key share received again, already applied: senderAgent=${senderAgentAddress} ` +
          `contextGraph=${contextGraphId}${message.subGraphName ? `/${message.subGraphName}` : ''} ` +
          `epoch=${message.epochId} messageIndex=${messageIndex}`,
        );
        return repeated;
      }

      const decrypted = await decryptSwmSenderKeyCandidate(message, state, SWM_SENDER_KEY_SKIPPED_MESSAGE_CACHE_LIMIT);

      const assetUal = await this.resolveKaLifecycleAssetUalFromWorkspacePlaintext(decrypted.plaintext, ctx);
      if (assetUal) {
        logKaLifecycleEvent(this.log, ctx, {
          assetUal,
          stage: 'sender_key',
          event: 'sender_key_payload_decrypted',
          role: 'receiver',
          localPeerId: this.peerId,
          localNodeIdentityId: this.identityId.toString(),
          metadata: {
            contextGraphId,
            subGraphName: message.subGraphName,
            senderAgentAddress,
            epochId: message.epochId,
            messageIndex,
            membershipHash: message.membershipHash,
          },
        });
      }

      this.log.info(
        ctx,
        `SWM sender-key broadcast receive success: senderAgent=${senderAgentAddress} ` +
        `contextGraph=${contextGraphId}${message.subGraphName ? `/${message.subGraphName}` : ''} ` +
        `epoch=${message.epochId} messageIndex=${messageIndex} membershipHash=${message.membershipHash}`,
      );
      this.logSwmSenderKeyDebugPlainPayload(ctx, 'plain-after-decrypt', decrypted.plaintext, {
        senderAgentAddress,
        contextGraphId,
        subGraphName: message.subGraphName,
        epochId: message.epochId,
        membershipHash: message.membershipHash,
        messageIndex,
      });
      let outcome: SharedMemoryApplyOutcome | undefined;
      try { return outcome = await apply(decrypted.plaintext); }
      finally {
        // Accepted writes and terminal refusals consume the key. Retryable
        // refusals and throws retain it while every authenticated receive
        // advances the chain through the same bounded persistence boundary.
        const keys = state.skippedChainKeys;
        if (outcome && (outcome.applied || !outcome.retryable)) {
          keys.delete(messageIndex);
          state.skippedRuns &&= withoutSkippedMessage(state.skippedRuns, messageIndex, decrypted.nextChainKey);
        }
        while (keys.size > SWM_SENDER_KEY_SKIPPED_MESSAGE_CACHE_LIMIT) keys.delete(Math.min(...keys.keys()));
        state.skippedRuns = state.skippedRuns?.slice(-SWM_SENDER_KEY_SKIPPED_MESSAGE_CACHE_LIMIT);
        await this.saveSwmSenderKeyState({ key, previous: previous!, next: state });
        state.appliedShares = withAppliedShare(state.appliedShares, message, outcome);
      }
    });
  }
}

/** Mutates only the caller's isolated candidate, never the live receive state. */
async function decryptSwmSenderKeyCandidate(
  message: SwmSenderKeyMessageMsg, state: LocalSwmSenderKeyReceiveState, cacheLimit: number,
): Promise<Awaited<ReturnType<typeof decryptSwmSenderKeyMessage>>> {
  const messageIndex = uint64ForProto(message.messageIndex);
  const savedKey = state.skippedChainKeys.get(messageIndex);
  const skipped = savedKey
    ? { from: messageIndex, chainKey: savedKey }
    : state.skippedRuns?.find(({ from, until }) => from <= messageIndex && messageIndex < until);
  if (!skipped) {
    if (messageIndex < state.nextMessageIndex) {
      const reason = `Sender Key replay rejected for index ${messageIndex}`;
      throw new Error(reason);
    }
    const gap = messageIndex - state.nextMessageIndex;
    if (gap > SWM_SENDER_KEY_MESSAGE_GAP_LIMIT) {
      const reason = `Sender Key message gap ${gap} exceeds the limit of ${SWM_SENDER_KEY_MESSAGE_GAP_LIMIT}`;
      throw new Error(reason);
    }
  }

  const start = skipped ?? { from: state.nextMessageIndex, chainKey: state.chainKey };
  let chainKey = start.chainKey;
  const decrypted = await decryptSwmSenderKeyMessage({
    message,
    senderSigningPublicKey: state.senderSigningPublicKey,
    // Runs only for a message that the epoch's sender signed.
    chainKey: () => {
      for (let index = start.from; index < messageIndex; index++) {
        if (!skipped && messageIndex - index <= cacheLimit) state.skippedChainKeys.set(index, chainKey);
        chainKey = ratchetSwmSenderChainKey(chainKey);
      }
      return chainKey;
    },
  });

  if (!skipped) {
    if (messageIndex - start.from > cacheLimit) {
      state.skippedRuns = [...state.skippedRuns ?? [], { ...start, until: messageIndex }];
    }
    state.chainKey = decrypted.nextChainKey;
    state.nextMessageIndex = messageIndex + 1;
  }
  // Kept until the message is used up, also one out of a run: its retry may follow a restart.
  state.skippedChainKeys.set(messageIndex, chainKey);
  return decrypted;
}
