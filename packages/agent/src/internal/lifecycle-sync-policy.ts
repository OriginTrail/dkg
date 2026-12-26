// SPDX-License-Identifier: Apache-2.0

import { resolveBooleanSwitch, resolveSyncReconcilerEnabled } from '../sync/backpressure.js';
import { type DKGAgentConfig } from '../dkg-agent-types.js';

export function syncReconcilerEnabled(config: Pick<DKGAgentConfig, 'syncReconcilerEnabled'>): boolean {
  return resolveSyncReconcilerEnabled(config.syncReconcilerEnabled);
}

export function syncOnConnectEnabled(config: Pick<DKGAgentConfig, 'syncOnConnectEnabled'>): boolean {
  return resolveBooleanSwitch(config.syncOnConnectEnabled, 'DKG_SYNC_ON_CONNECT_ENABLED', true);
}

export function durableSyncEnabled(config: Pick<DKGAgentConfig, 'durableSyncEnabled'>): boolean {
  return resolveBooleanSwitch(config.durableSyncEnabled, 'DKG_DURABLE_SYNC_ENABLED', true);
}
