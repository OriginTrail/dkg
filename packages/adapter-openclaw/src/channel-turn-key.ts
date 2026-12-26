// SPDX-License-Identifier: Apache-2.0
export const CHANNEL_NAME = 'dkg-ui';

/** Strip identity to safe characters and cap length to prevent injection into session keys / URIs. */
export function sanitizeIdentity(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'unknown';
}

export function turnSession(identity: string): string {
  return identity && identity !== 'owner'
    ? `openclaw:${CHANNEL_NAME}:${sanitizeIdentity(identity)}`
    : `openclaw:${CHANNEL_NAME}`;
}

/** Match the daemon's (working memory, session, turn) identity. An
 * unscoped request uses its own slot even for caller-chosen turn IDs. */
export function turnKey(identity: string, turnId: string, address?: string): string {
  return JSON.stringify([address?.toLowerCase() ?? null, turnSession(identity), turnId]);
}

/** Upstream dmScope can map every peer to one main session. Pin a
 * separate transcript for a verified agent even with owner identity. */
export function conversationPeer(identity: string, address?: string): string {
  if (address) {
    // Keep owner distinct from any worker even if its name sanitizes to 'owner'.
    const slot = identity && identity !== 'owner' ? `worker:${sanitizeIdentity(identity)}` : 'owner';
    return `dkg-ui:${address.toLowerCase()}:${slot}`;
  }
  // Reserve the owner prefix even on legacy runtimes routing by sender alone.
  return /^dkg-ui:/i.test(identity) ? sanitizeIdentity(identity) : identity || 'owner';
}

export function conversationRoute<T extends { sessionKey: string; agentId: string }>(
  resolved: T, identity: string, address?: string,
): T {
  const suffix = address ? conversationPeer(identity, address)
    : identity && identity !== 'owner' ? sanitizeIdentity(identity) : undefined;
  return suffix ? { ...resolved, sessionKey: `agent:${resolved.agentId}:${suffix}` } : { ...resolved };
}

/** Whether `conversationRoute` built this session key for one verified agent. An unscoped
 * identity can't produce such a key: `sanitizeIdentity` strips its colons. */
export function isAgentScopedSessionKey(sessionKey: string | undefined): boolean {
  return !!sessionKey && /:dkg-ui:0x[0-9a-f]{40}:(?:owner$|worker:)/i.test(sessionKey);
}

/** Whether a typed hook of OpenClaw speaks of a chat in our own channel. The channel is in
 * `channel` or `messageProvider`; since OpenClaw 2026.5.2 `channelId` can name the conversation instead. */
export function isOwnChannelContext(ctx: { channel?: unknown; messageProvider?: unknown; channelId?: unknown; sessionKey?: unknown } | undefined): boolean {
  return [ctx?.channel, ctx?.messageProvider, ctx?.channelId].some(name => typeof name === 'string' && name.trim().toLowerCase() === CHANNEL_NAME)
    || (typeof ctx?.sessionKey === 'string' && isAgentScopedSessionKey(ctx.sessionKey));
}

/** What our channel puts behind the user's text for the model, and what it sends without any text. */
export const CHAT_CONTEXT_HEADING = 'Context for this chat turn:';
export const ATTACHMENTS_HEADING = 'Attached Working Memory items:';
export const EMPTY_TURN = 'User sent an empty chat turn.';
