// SPDX-License-Identifier: Apache-2.0

/** Connected peers that are not known to be rejected; Cores first, then by id. */
export function connectedPeersCoresFirst(
  libp2p: { readonly peerId: { toString(): string }; getPeers(): readonly { toString(): string }[] },
  admission: { isRejectedPeer(peerId: string): boolean } | undefined,
  capabilities: { supportsCore(peerId: string): boolean } | undefined,
): string[] {
  const connected = new Set(libp2p.getPeers().map((peer) => peer.toString()));
  connected.delete(libp2p.peerId.toString());
  const isCore = (peerId: string) => capabilities?.supportsCore(peerId) === true;
  return [...connected]
    .filter((peerId) => admission?.isRejectedPeer(peerId) !== true)
    .sort((a, b) => (Number(isCore(b)) - Number(isCore(a))) || (a < b ? -1 : a > b ? 1 : 0));
}
