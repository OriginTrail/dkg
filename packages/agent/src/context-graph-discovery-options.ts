// SPDX-License-Identifier: Apache-2.0
import type { ContextGraphRegistryDiscoveryOptions } from '@origintrail-official/dkg-chain';
/** Shared scan configuration plus the agent's partial-failure policy. */
export type DiscoverContextGraphsFromChainOptions = ContextGraphRegistryDiscoveryOptions & {
  throwOnChainScanFailure?: boolean;
};

/** Agent compatibility facade; scan modes and their normalization are chain-owned. */
export {
  normalizeContextGraphRegistryDiscoveryScan as normalizeContextGraphDiscoveryScan,
  legacyChainListScanOptions,
  type ContextGraphRegistryDiscoveryScan as NormalizedContextGraphDiscoveryScan,
} from '@origintrail-official/dkg-chain';
