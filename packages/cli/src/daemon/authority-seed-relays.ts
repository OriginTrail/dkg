// SPDX-License-Identifier: Apache-2.0
/** Which relays of the network file an Edge may take its first index of graph access from. */

export interface DeploymentIdentity { readonly chainId?: string; readonly hubAddress?: string }

export type AuthoritySeedRelays =
  /** The same chain and Hub, as far as both sides name them. */
  | { readonly kind: 'use'; readonly relays: readonly string[] }
  | { readonly kind: 'none' }
  | { readonly kind: 'other-deployment'; readonly reason: string };

/** `base:8453` and `evm:8453` name the same chain; an id without a number is compared as it is. */
const chainNumber = (chainId: string): string => /(?:^|:)(\d+)$/.exec(chainId)?.[1] ?? chainId;

/**
 * The relays of a network file know the graphs of that network only. A node that
 * takes its chain or its Hub from somewhere else (a local network, a private
 * deployment) would ask them for an index they don't have and wait for nothing.
 */
export function authoritySeedRelays(input: {
  readonly relay: string | undefined;
  readonly network: { readonly relays?: readonly string[]; readonly chain?: DeploymentIdentity } | null | undefined;
  readonly chain: DeploymentIdentity | undefined;
}): AuthoritySeedRelays {
  const relays = input.network?.relays ?? [];
  if (input.relay === 'none' || relays.length === 0) return { kind: 'none' };
  const theirs = input.network?.chain;
  const ours = input.chain;
  if (theirs?.chainId && ours?.chainId && chainNumber(theirs.chainId) !== chainNumber(ours.chainId)) {
    return { kind: 'other-deployment', reason: `this node is on chain ${ours.chainId}, they are on ${theirs.chainId}` };
  }
  if (theirs?.hubAddress && ours?.hubAddress && theirs.hubAddress.toLowerCase() !== ours.hubAddress.toLowerCase()) {
    return { kind: 'other-deployment', reason: `this node uses Hub ${ours.hubAddress}, they use ${theirs.hubAddress}` };
  }
  return { kind: 'use', relays };
}

/** The same as the agent's `networkRelays`; says in the log when they are left out. */
export function networkRelaysForAuthoritySeed(
  input: Parameters<typeof authoritySeedRelays>[0],
  log: (line: string) => void,
): readonly string[] {
  const decision = authoritySeedRelays(input);
  if (decision.kind === 'other-deployment') {
    log(`[info] [authority-index] the relays of the network file are not asked for an index: ${decision.reason}`);
  }
  return decision.kind === 'use' ? decision.relays : [];
}
