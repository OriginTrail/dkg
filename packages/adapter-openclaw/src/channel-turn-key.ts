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
