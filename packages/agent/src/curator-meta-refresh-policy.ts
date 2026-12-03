// SPDX-License-Identifier: Apache-2.0
import { META_REFRESH_COOLDOWN_MS } from './dkg-agent-constants.js';

export interface CuratorMetaRefreshOwner {
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
}

export function refreshOwnerCurrent(owner: CuratorMetaRefreshOwner | undefined): boolean {
  return owner === undefined || (!owner.signal.aborted && owner.isCurrent());
}

export function curatorMetaRefreshCoolingDown(
  timestamps: ReadonlyMap<string, number>,
  contextGraphId: string,
  force: boolean | undefined,
): boolean {
  const lastRefresh = timestamps.get(contextGraphId) ?? 0;
  return !force && Date.now() - lastRefresh < META_REFRESH_COOLDOWN_MS;
}

