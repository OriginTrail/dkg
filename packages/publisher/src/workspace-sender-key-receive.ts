// SPDX-License-Identifier: Apache-2.0
import type { OperationContext, SwmSenderKeyMessageMsg, WorkspacePublishRequestMsg, GossipEnvelopeMsg, EncryptedWorkspacePayloadMsg } from '@origintrail-official/dkg-core';
import type { SharedMemoryApplyOutcome } from './workspace-handler.js';

/** A decrypted message owns its receive position until its apply outcome settles. */
export interface WorkspaceSenderKeyReceiveReceipt {
  readonly plaintext: Uint8Array;
  settle(accepted: boolean): Promise<void>;
}
export type WorkspaceSenderKeyDecryption = Uint8Array | WorkspaceSenderKeyReceiveReceipt;
export type WorkspaceSenderKeyDecryptor = (
  message: SwmSenderKeyMessageMsg, contextGraphId: string, ctx: OperationContext,
) => Promise<WorkspaceSenderKeyDecryption>;

export async function settleWorkspaceSenderKeyReceive(
  apply: (register: (decryption: WorkspaceSenderKeyDecryption) => Uint8Array) => Promise<SharedMemoryApplyOutcome>,
  failed: (error: unknown) => SharedMemoryApplyOutcome,
): Promise<SharedMemoryApplyOutcome> {
  let receipt: WorkspaceSenderKeyReceiveReceipt | undefined;
  let accepted = false;
  try {
    try {
      const outcome = await apply(decryption => {
        if (decryption instanceof Uint8Array) return decryption;
        receipt = decryption;
        return decryption.plaintext;
      });
      accepted = outcome.applied;
      return outcome;
    } finally {
      await receipt?.settle(accepted);
    }
  } catch (error) { return failed(error); }
}

export interface WorkspaceGossipDecodeResult {
  request?: WorkspacePublishRequestMsg;
  envelope?: GossipEnvelopeMsg;
  signedPayload: Uint8Array;
  encryptedPayload?: EncryptedWorkspacePayloadMsg;
  senderKeyMessage?: SwmSenderKeyMessageMsg;
  encrypted: boolean;
}

