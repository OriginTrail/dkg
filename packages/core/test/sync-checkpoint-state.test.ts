// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  transitionSyncCheckpointManifestOffset, transitionSyncCheckpointResponderSession,
} from '../src/sync-checkpoint-state.js';

describe('the position of a sync when a peer opens a new session', () => {
  const [listA, listB] = [`sha256:${'aa'.repeat(32)}`, `sha256:${'bb'.repeat(32)}`] as const;
  const common = { key: 'data', ttlMs: 60_000 };
  const existing = transitionSyncCheckpointManifestOffset({ ...common, value: 512, manifestDigest: listA, nowMs: 1_000 });
  const session = { ...common, existing, sessionId: 'session', expiresAtMs: 10_000, nowMs: 2_000 };

  it('stays where it was for the same list of records', () => {
    expect(transitionSyncCheckpointResponderSession({ ...session, manifestDigest: listA }))
      .toMatchObject({ offset: 512, responderSessionOffset: 512, manifestDigest: listA });
  });

  it('is the start for another list of records', () => {
    expect(transitionSyncCheckpointResponderSession({ ...session, manifestDigest: listB }))
      .toMatchObject({ offset: 0, responderSessionOffset: 0, manifestDigest: listB });
  });
});
