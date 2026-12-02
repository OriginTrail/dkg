// SPDX-License-Identifier: Apache-2.0
import type { OperationContext, SwmSenderKeyMessageMsg, WorkspacePublishRequestMsg, GossipEnvelopeMsg, EncryptedWorkspacePayloadMsg } from '@origintrail-official/dkg-core';
import type { SharedMemoryApplyOutcome } from './workspace-handler.js';

/** The receiver owns decryption, application and receive-state persistence in one scope. */
export type WorkspaceSenderKeyReceiver = (
  message: SwmSenderKeyMessageMsg, contextGraphId: string, ctx: OperationContext,
  apply: (plaintext: Uint8Array) => Promise<SharedMemoryApplyOutcome>,
) => Promise<SharedMemoryApplyOutcome>;
/** Compatibility boundary for existing byte-only integrations. */
export type WorkspaceSenderKeyDecryptor = (
  message: SwmSenderKeyMessageMsg, contextGraphId: string, ctx: OperationContext,
) => Promise<Uint8Array>;

export interface WorkspaceGossipDecodeResult {
  request?: WorkspacePublishRequestMsg;
  envelope?: GossipEnvelopeMsg;
  signedPayload: Uint8Array;
  encryptedPayload?: EncryptedWorkspacePayloadMsg;
  senderKeyMessage?: SwmSenderKeyMessageMsg;
  encrypted: boolean;
}

/** Transport and policy evidence captured before applying a decoded request. */
export interface WorkspaceRequestApplyContext {
  readonly contextGraphId: string;
  readonly encodedSubGraphName: string | null;
  readonly fromPeerId: string;
  readonly ctx: OperationContext;
  readonly onPhase?: import('./publisher.js').PhaseCallback;
  readonly envelope?: GossipEnvelopeMsg;
  readonly signedPayload: Uint8Array;
  readonly allowedPeers: string[] | null;
  readonly trustedReplay: boolean;
}
