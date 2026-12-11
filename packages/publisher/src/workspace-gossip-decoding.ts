import { decodeGossipEnvelope, decodeEncryptedWorkspacePayload, decodeSwmSenderKeyMessage as decodeSwmSenderKeyMessageWire,
  decodeWorkspacePublishRequest, GOSSIP_ENVELOPE_VERSION, GOSSIP_TYPE_WORKSPACE_PUBLISH, GOSSIP_TYPE_WORKSPACE_PUBLISH_CHUNKED,
  ENCRYPTED_WORKSPACE_ENVELOPE_TYPE, SWM_SENDER_KEY_MESSAGE_TYPE } from '@origintrail-official/dkg-core';
import type { GossipEnvelopeMsg, EncryptedWorkspacePayloadMsg, SwmSenderKeyMessageMsg, WorkspacePublishRequestMsg } from '@origintrail-official/dkg-core';

export type WorkspaceGossipDecodeResult = {
  readonly kind: 'host-chunk';
  readonly envelope: GossipEnvelopeMsg;
  readonly signedPayload: Uint8Array;
  readonly encrypted: true;
  readonly request?: never;
} | {
  readonly kind: 'publish';
  request?: WorkspacePublishRequestMsg;
  envelope?: GossipEnvelopeMsg;
  signedPayload: Uint8Array;
  encryptedPayload?: EncryptedWorkspacePayloadMsg;
  senderKeyMessage?: SwmSenderKeyMessageMsg;
  encrypted: boolean;
};


export function decodeWorkspaceGossipMessage(data: Uint8Array): WorkspaceGossipDecodeResult {
    let envelope: GossipEnvelopeMsg | undefined;
    try {
      envelope = decodeGossipEnvelope(data);
    } catch {
      // Legacy raw workspace messages are still valid for non-agent-gated CGs.
    }
    if (
      envelope?.version === GOSSIP_ENVELOPE_VERSION &&
      envelope.type === GOSSIP_TYPE_WORKSPACE_PUBLISH &&
      envelope.payload &&
      envelope.payload.length > 0
    ) {
      const signedPayload = new Uint8Array(envelope.payload);
      const encryptedPayload = maybeEncryptedPayload(signedPayload);
      const senderKeyMessage = encryptedPayload ? undefined : maybeSenderKey(signedPayload);
      return {
        kind: 'publish',
        request: encryptedPayload || senderKeyMessage ? undefined : decodeWorkspacePublishRequest(signedPayload),
        envelope,
        signedPayload,
        encryptedPayload,
        senderKeyMessage,
        encrypted: encryptedPayload !== undefined || senderKeyMessage !== undefined,
      };
    }
    // OT-RFC-38 LU-11 chunked curated publish envelope. The payload is
    // `[32-byte batchId][ciphertext]` and is NEVER a WorkspacePublishRequest
    // — pre-LU-11 cores would (correctly) drop this in the legacy decoder.
    // We surface it here as `signedPayload = envelope.payload` so the
    // chunked-aware ingest path can run its own [batchId|ct] split AND so
    // `verifyHostModeEnvelopeAuthority` can pick the V2 signing helper
    // via the decoded host-chunk variant. Member apply handles that variant
    // exhaustively before accessing publish-only fields.
    if (
      envelope?.version === GOSSIP_ENVELOPE_VERSION &&
      envelope.type === GOSSIP_TYPE_WORKSPACE_PUBLISH_CHUNKED &&
      envelope.payload &&
      envelope.payload.length > 0
    ) {
      return {
        kind: 'host-chunk',
        envelope,
        signedPayload: new Uint8Array(envelope.payload),
        encrypted: true,
      };
    }
    return {
      kind: 'publish',
      request: decodeWorkspacePublishRequest(data),
      signedPayload: data,
      encrypted: false,
    };
  }

function maybeEncryptedPayload(payload: Uint8Array): EncryptedWorkspacePayloadMsg | undefined {
    try {
      const encrypted = decodeEncryptedWorkspacePayload(payload);
      return encrypted.type === ENCRYPTED_WORKSPACE_ENVELOPE_TYPE ? encrypted : undefined;
    } catch {
      return undefined;
    }
  }

function maybeSenderKey(payload: Uint8Array): SwmSenderKeyMessageMsg | undefined {
    try {
      const message = decodeSwmSenderKeyMessageWire(payload);
      return message.type === SWM_SENDER_KEY_MESSAGE_TYPE ? message : undefined;
    } catch {
      return undefined;
    }
  }

