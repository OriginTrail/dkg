// SPDX-License-Identifier: Apache-2.0

/**
 * Stable per-edge placement for secondary reservations. Keep the first relay
 * common for callers pinned to that relay. All addresses, including standby
 * candidates, remain available for fallback and watchdog retries.
 */
export function orderedRelayTargets<T>(
  candidates: readonly T[], count: number, order: 'listed' | 'spread' | undefined, localPeer: string,
): readonly T[] {
  if (order !== 'spread' || count < 2 || count >= candidates.length) return candidates;
  // Deterministic distribution only. Include the entire peer ID because
  // base58 public key IDs share a long prefix.
  let seed = 0;
  for (let i = 0; i < localPeer.length; ++i) seed = (Math.imul(seed, 31) + localPeer.charCodeAt(i)) >>> 0;
  const start = 1 + seed % (candidates.length - 1);
  return [candidates[0]!, ...candidates.slice(start), ...candidates.slice(1, start)];
}
