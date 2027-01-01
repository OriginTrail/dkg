// SPDX-License-Identifier: Apache-2.0
import type { EvmAddressV1 } from '@origintrail-official/dkg-core';
import type { DKGAgent } from '../dkg-agent.js';

/** Select a principal only from the roster authenticated by this read. */
export function selectCatalogLocalAgent(
  agent: DKGAgent, contextGraphId: string, roster: readonly string[] | null,
): EvmAddressV1 | null {
  if (roster === null) return null;
  const matches = agent.findRfc64CatalogLocalAgentsV1(contextGraphId, roster);
  return matches.length === 1 ? matches[0]! : null;
}
