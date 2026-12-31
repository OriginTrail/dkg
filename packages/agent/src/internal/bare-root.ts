// SPDX-License-Identifier: Apache-2.0

/** A merkle root as it is compared: lowercase hex digits without 0x. None for an empty one. Expects the value, not an RDF literal. */
export const bareRoot = (root?: string | null): string | undefined => root?.toLowerCase().replace(/^0x/, '') || undefined;
