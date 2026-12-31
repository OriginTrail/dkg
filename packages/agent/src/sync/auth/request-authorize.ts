import { ethers } from 'ethers';
import type { OperationContext } from '@origintrail-official/dkg-core';
import type { SyncRequestEnvelope } from './request-build.js';
import { isMemberRecoveryAuthorized } from '../../swm/member-recovery-auth.js';
import type { ContextGraphAgentGateAuthority } from '../../internal/context-graph-authority/context-graph-authority.js';
import {
  CONTEXT_GRAPH_AUTHORITY_RPC_SITES as CG_AUTH_RPC_SITES,
  withRpcUsageSite,
} from '@origintrail-official/dkg-chain';

interface AuthLookupOptions {
  signal?: AbortSignal;
}

/** The agent gate of one sync decision. */
export type SyncAgentGate =
  /** The graph has no agent gate. */
  | { readonly kind: 'ungated' }
  /** Its authority could not be read: it holds nobody, and decides as an empty list. */
  | { readonly kind: 'unavailable' }
  /** The agents the graph's metadata lists. */
  | { readonly kind: 'listed'; readonly addresses: readonly string[] }
  /** The graph's authoritative roster: it decides alone, whatever local metadata adds. */
  | { readonly kind: 'roster'; readonly addresses: readonly string[] };

/**
 * The gate of a sync decision. A local revocation takes effect at once, also on a
 * roster that changes only when the curator's next rotation lands.
 */
export function syncAgentGateOf(authority: ContextGraphAgentGateAuthority, revokedAgents: readonly string[]): SyncAgentGate {
  if (authority.kind === 'ungated') return { kind: 'ungated' };
  if (authority.kind === 'unavailable') return { kind: 'unavailable' };
  const revoked = new Set(revokedAgents.map((address) => address.toLowerCase()));
  const addresses = authority.agentAddresses.filter((address) => !revoked.has(address.toLowerCase()));
  return authority.conclusive === true ? { kind: 'roster', addresses } : { kind: 'listed', addresses };
}

interface AuthorizeSyncRequestParams {
  ctx: OperationContext;
  request: SyncRequestEnvelope;
  remotePeerId: string;
  localPeerId: string;
  syncAuthMaxAgeMs: number;
  seenRequestIds: Map<string, number>;
  computeSyncDigest: (
    contextGraphId: string,
    offset: number,
    limit: number,
    includeSharedMemory: boolean,
    targetPeerId: string,
    requesterPeerId: string,
    requestId: string,
    issuedAtMs: number,
    requesterAgentAddress: string | undefined,
    authPurpose?: string,
    authSelector?: string,
  ) => Uint8Array;
  verifyIdentity?: (recoveredAddress: string, claimedIdentityId: bigint, options?: AuthLookupOptions) => Promise<boolean>;
  getParticipants: (contextGraphId: string, options?: AuthLookupOptions) => Promise<string[] | null>;
  getAllowedPeers: (contextGraphId: string, options?: AuthLookupOptions) => Promise<string[] | null>;
  getAgentGate: (contextGraphId: string, options?: AuthLookupOptions) => Promise<SyncAgentGate>;
  /**
   * Per-agent map of libp2p peer-ids / op-keys an agent has delegated
   * to act on its behalf for sync. Keyed by the lowercased agent
   * address (the principal of the signed delegation).
   *
   * Auth binds the lookup to `request.requesterAgentAddress` (the
   * "on behalf of" claim in the envelope) so a delegation granted by
   * agent A doesn't authorise traffic claiming to act for agent B,
   * even when both agents are hosted on the same node and share the
   * same op-key. This is the single most important property of the
   * delegation gate: graph-wide unions silently widen access.
   */
  getAllowedDelegateePeers: (contextGraphId: string, options?: AuthLookupOptions) => Promise<Map<string, string[]>>;
  getAllowedDelegateeKeys: (contextGraphId: string, options?: AuthLookupOptions) => Promise<Map<string, string[]>>;
  /**
   * R9 (SECURITY) — FRESH, `_meta`-only member-recovery gate. MUST resolve
   * `allowedAgents ∪ participantAgents` minus `revokedAgents` from a fresh read
   * of the CG `_meta` projection, and MUST NOT fold in the network-influenced
   * subscription cache (poisonable — see `member-recovery-auth.ts`). Used ONLY
   * for `request.recovery`: the gate value is passed straight to
   * `isMemberRecoveryAuthorized`, which hard-denies on null/empty and never
   * widens. Distinct from `getAgentGate` (which DOES fold in the subscription
   * cache on a graph without an authoritative roster).
   */
  getMemberRecoveryGate: (contextGraphId: string, options?: AuthLookupOptions) => Promise<string[] | null>;
  refreshMetaFromCurator: (contextGraphId: string, options?: AuthLookupOptions) => Promise<boolean>;
  /** An allowed request carried the signature of this wallet, a member of the graph, on the requesting peer. */
  onMemberWalletSigned?: (wallet: string) => void;
  signal?: AbortSignal;
  logWarn: (ctx: OperationContext, message: string) => void;
  logInfo: (ctx: OperationContext, message: string) => void;
}

function asAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name === 'AbortError') return reason;
    const err = new Error(reason.message || 'aborted');
    err.name = 'AbortError';
    (err as Error & { cause?: unknown }).cause = reason;
    return err;
  }
  const err = new Error(typeof reason === 'string' ? reason : 'aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw asAbortError(signal.reason);
}

export function isSyncRequestEnvelopeBoundToPeer(
  request: SyncRequestEnvelope,
  remotePeerId: string,
  localPeerId: string,
): request is SyncRequestEnvelope & { targetPeerId: string; requesterPeerId: string } {
  return request.targetPeerId === localPeerId && request.requesterPeerId === remotePeerId;
}

export async function authorizePrivateSyncRequest(params: AuthorizeSyncRequestParams): Promise<boolean> {
  const {
    ctx,
    request,
    remotePeerId,
    localPeerId,
    syncAuthMaxAgeMs,
    seenRequestIds,
    computeSyncDigest,
    verifyIdentity,
    getParticipants,
    getAllowedPeers,
    getAgentGate,
    getAllowedDelegateePeers,
    getAllowedDelegateeKeys,
    getMemberRecoveryGate,
    refreshMetaFromCurator,
    onMemberWalletSigned,
    signal,
    logWarn,
    logInfo,
  } = params;

  throwIfAborted(signal);
  const lookupOptions = signal ? { signal } : undefined;

  const now = Date.now();
  for (const [requestId, seenAt] of seenRequestIds) {
    if (now - seenAt > syncAuthMaxAgeMs) {
      seenRequestIds.delete(requestId);
    }
  }

  let requesterIdentityId = 0n;
  try { requesterIdentityId = request.requesterIdentityId ? BigInt(request.requesterIdentityId) : 0n; } catch {}

  if (
    !isSyncRequestEnvelopeBoundToPeer(request, remotePeerId, localPeerId) ||
    !request.requestId ||
    request.issuedAtMs == null ||
    now - request.issuedAtMs > syncAuthMaxAgeMs ||
    now < request.issuedAtMs - 5000 ||
    !request.requesterSignatureR ||
    !request.requesterSignatureVS
  ) {
    logWarn(
      ctx,
      `Denied sync request for "${request.contextGraphId}": malformed or mismatched envelope (requesterPeer=${request.requesterPeerId ?? 'n/a'} targetPeer=${request.targetPeerId ?? 'n/a'} remotePeer=${remotePeerId} identityId=${request.requesterIdentityId ?? '0'} agentAddress=${request.requesterAgentAddress ?? 'n/a'})`,
    );
    return false;
  }

  if (seenRequestIds.has(request.requestId)) {
    logWarn(ctx, `Denied sync request for "${request.contextGraphId}": replay detected for request ${request.requestId}`);
    return false;
  }

  const digest = computeSyncDigest(
    request.contextGraphId,
    request.offset,
    request.limit,
    request.includeSharedMemory,
    request.targetPeerId,
    request.requesterPeerId,
    request.requestId,
    request.issuedAtMs,
    request.requesterAgentAddress,
    request.authPurpose,
    request.authSelector,
  );

  let recoveredAddress: string;
  try {
    recoveredAddress = ethers.recoverAddress(ethers.hashMessage(digest), {
      r: request.requesterSignatureR,
      yParityAndS: request.requesterSignatureVS,
    });
  } catch {
    logWarn(ctx, `Denied sync request for "${request.contextGraphId}": failed to recover signer (identityId=${request.requesterIdentityId ?? '0'} agentAddress=${request.requesterAgentAddress ?? 'n/a'})`);
    return false;
  }

  if (requesterIdentityId > 0n) {
    if (typeof verifyIdentity !== 'function') {
      logWarn(ctx, `Denied sync request for "${request.contextGraphId}": identity verification unavailable (identityId=${requesterIdentityId.toString()} signer=${recoveredAddress})`);
      return false;
    }
    const validIdentity = await verifyIdentity(recoveredAddress, requesterIdentityId, lookupOptions);
    throwIfAborted(signal);
    if (!validIdentity) {
      logWarn(ctx, `Denied sync request for "${request.contextGraphId}": signer ${recoveredAddress} does not verify for identityId=${requesterIdentityId.toString()}`);
      return false;
    }
  } else if (!request.requesterAgentAddress || recoveredAddress.toLowerCase() !== request.requesterAgentAddress.toLowerCase()) {
    logWarn(ctx, `Denied sync request for "${request.contextGraphId}": edge signer mismatch (signer=${recoveredAddress} requesterAgentAddress=${request.requesterAgentAddress ?? 'n/a'})`);
    return false;
  }

  // R9 (SECURITY) — member-recovery branch. Recovery serves PLAINTEXT
  // member-to-member, so once the crypto prologue above has authenticated the
  // request (envelope shape, freshness, replay, signer recovery, identity/edge
  // binding), the ACL is the ONLY barrier left. Swap the normal fail-open
  // participant/peer resolution for the strict members-only hard-deny gate and
  // do NOT fall through. The decision is on the cryptographically RECOVERED
  // `recoveredAddress` — NOT `request.requesterAgentAddress` (a signed but
  // self-asserted claim any valid signer can set; checking it on the identity
  // path would be an auth bypass). The gate is a FRESH `_meta`-only read; null/
  // empty hard-denies and we never widen via `refreshMetaFromCurator`.
  if (request.recovery) {
    const recoveryGate = await withRpcUsageSite(
      CG_AUTH_RPC_SITES.syncRecovery,
      () => getMemberRecoveryGate(request.contextGraphId, lookupOptions),
    );
    throwIfAborted(signal);
    const recoveryAllowed = isMemberRecoveryAuthorized(recoveredAddress, recoveryGate);
    logInfo(
      ctx,
      `Member-recovery sync auth for "${request.contextGraphId}": signer=${recoveredAddress} identityId=${requesterIdentityId.toString()} gateCount=${recoveryGate?.length ?? 0} allowed=${recoveryAllowed}`,
    );
    if (recoveryAllowed) {
      throwIfAborted(signal);
      seenRequestIds.set(request.requestId, now);
    } else {
      logWarn(ctx, `Denied member-recovery sync request for "${request.contextGraphId}": signer ${recoveredAddress} not in members-only gate (gateCount=${recoveryGate?.length ?? 0})`);
    }
    return recoveryAllowed;
  }

  let participants = await getParticipants(request.contextGraphId, lookupOptions);
  throwIfAborted(signal);
  let agentGate = await withRpcUsageSite(
    CG_AUTH_RPC_SITES.syncAuthorize,
    () => getAgentGate(request.contextGraphId, lookupOptions),
  );
  throwIfAborted(signal);
  let allowedPeers = await getAllowedPeers(request.contextGraphId, lookupOptions);
  throwIfAborted(signal);
  let allowedDelegateePeers = await getAllowedDelegateePeers(request.contextGraphId, lookupOptions);
  throwIfAborted(signal);
  let allowedDelegateeKeys = await getAllowedDelegateeKeys(request.contextGraphId, lookupOptions);
  throwIfAborted(signal);
  // Members are wallets. An identity id among the participants names no signer.
  const isParticipantAllowed = () => participants?.some((p) =>
    p.toLowerCase() === recoveredAddress.toLowerCase(),
  ) ?? false;
  const agentGateAddresses = (): readonly string[] => (
    agentGate.kind === 'listed' || agentGate.kind === 'roster' ? agentGate.addresses : []
  );
  const isOnAgentGate = (address: string) => agentGateAddresses().some((agent) =>
    agent.toLowerCase() === address.toLowerCase(),
  );
  const isAgentGateAllowed = () => isOnAgentGate(recoveredAddress);
  const isPeerAllowed = () => allowedPeers?.includes(remotePeerId) ?? false;
  // Agent-signed delegation. The envelope's `requesterAgentAddress`
  // is the "on behalf of" claim — the agent the joiner's node says
  // it's representing. We then look up the delegation entity for
  // THAT specific agent and verify the carrier identifiers
  // (op-key signer and/or transport peer-id) match what the agent
  // signed. Without an explicit principal claim we deny on this path
  // — graph-wide union would let any node hosting an approved agent
  // sync data on behalf of an unapproved one.
  const claimedAgent = request.requesterAgentAddress?.toLowerCase();
  const isDelegateePeerAllowed = () =>
    !!claimedAgent && (allowedDelegateePeers.get(claimedAgent)?.includes(remotePeerId) ?? false);
  const isDelegateeKeyAllowed = () =>
    !!claimedAgent && (allowedDelegateeKeys.get(claimedAgent)?.includes(recoveredAddress.toLowerCase()) ?? false);
  const isDelegateeAllowed = () => isDelegateePeerAllowed() || isDelegateeKeyAllowed();
  const resolveAllowed = (): boolean => {
    switch (agentGate.kind) {
      case 'roster':
        // An authoritative roster decides alone: a delegation counts for an agent
        // on it, and the metadata lists of this node add nobody to it.
        if (isDelegateeAllowed() && isOnAgentGate(claimedAgent!)) return true;
        if (allowedPeers !== null) return isPeerAllowed() && isAgentGateAllowed();
        return isAgentGateAllowed();
      case 'listed':
      case 'unavailable':
        if (isDelegateeAllowed()) return true;
        if (allowedPeers !== null) return isPeerAllowed() && isAgentGateAllowed();
        return isParticipantAllowed() || isPeerAllowed();
      case 'ungated':
        return isDelegateeAllowed() || isParticipantAllowed() || isPeerAllowed();
    }
  };

  let allowed = resolveAllowed();

  if (!allowed) {
    const refreshed = await refreshMetaFromCurator(request.contextGraphId, lookupOptions);
    throwIfAborted(signal);
    if (refreshed) {
      participants = await getParticipants(request.contextGraphId, lookupOptions);
      throwIfAborted(signal);
      agentGate = await withRpcUsageSite(
        CG_AUTH_RPC_SITES.syncAuthorizeRetry,
        () => getAgentGate(request.contextGraphId, lookupOptions),
      );
      throwIfAborted(signal);
      allowedPeers = await getAllowedPeers(request.contextGraphId, lookupOptions);
      throwIfAborted(signal);
      allowedDelegateePeers = await getAllowedDelegateePeers(request.contextGraphId, lookupOptions);
      throwIfAborted(signal);
      allowedDelegateeKeys = await getAllowedDelegateeKeys(request.contextGraphId, lookupOptions);
      throwIfAborted(signal);
      allowed = resolveAllowed();
    }
  }

  const delegateePeerSetForClaim = claimedAgent ? allowedDelegateePeers.get(claimedAgent)?.length ?? 0 : 0;
  const delegateeKeySetForClaim = claimedAgent ? allowedDelegateeKeys.get(claimedAgent)?.length ?? 0 : 0;
  logInfo(
    ctx,
    `Private sync auth for "${request.contextGraphId}": identityId=${requesterIdentityId.toString()} signer=${recoveredAddress} requesterAgentAddress=${request.requesterAgentAddress ?? 'n/a'} participantCount=${participants?.length ?? 0} agentGate=${agentGate.kind} agentGateCount=${agentGateAddresses().length} delegateePeerCount=${delegateePeerSetForClaim} delegateeKeyCount=${delegateeKeySetForClaim} peerAllowed=${isPeerAllowed()} delegateeAllowed=${isDelegateeAllowed()} allowed=${allowed}`,
  );

  if (allowed) {
    throwIfAborted(signal);
    seenRequestIds.set(request.requestId, now);
    if (requesterIdentityId === 0n && isAgentGateAllowed()) onMemberWalletSigned?.(recoveredAddress);
  }
  return allowed;
}
