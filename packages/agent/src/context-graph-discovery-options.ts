// SPDX-License-Identifier: Apache-2.0
/** Agent compatibility facade; scan modes and their normalization are chain-owned. */
export {
  normalizeContextGraphRegistryDiscoveryScan as normalizeContextGraphDiscoveryScan,
  legacyChainListScanOptions,
  type ContextGraphRegistryDiscoveryOptions as DiscoverContextGraphsFromChainOptions,
  type ContextGraphRegistryDiscoveryScan as NormalizedContextGraphDiscoveryScan,
} from '@origintrail-official/dkg-chain';
