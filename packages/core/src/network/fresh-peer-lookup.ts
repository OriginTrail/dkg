// SPDX-License-Identifier: Apache-2.0
import type { KadDHT } from '@libp2p/kad-dht';
import { peerDiscoverySymbol, type PeerDiscoveryProvider, type PeerId } from '@libp2p/interface';

// The DHT emits discovered peers before returning a query result. Install
// this listener before libp2p subscribes and merges those events. Only the
// queried target's circuit-bearing announcements need deferred persistence.
export interface RefreshableDHT extends KadDHT {
  findFreshPeer(id: PeerId, signal: AbortSignal): Promise<string[]>;
}

export function isCircuitAddress(address: string): boolean {
  return address.includes('/p2p-circuit');
}

export function withDeferredCircuits<T>(create: (components: T) => KadDHT) {
  return (components: T): RefreshableDHT => {
    const dht = create(components);
    const targets = new Map<string, number>();
    const discovery = (dht as KadDHT & PeerDiscoveryProvider)[peerDiscoverySymbol];
    discovery.addEventListener('peer', event => {
      const peer = event.detail;
      if (targets.has(peer.id.toString()) && peer.multiaddrs.some(addr => isCircuitAddress(addr.toString()))) {
        event.stopImmediatePropagation();
      }
    });
    return Object.assign(dht, {
      findFreshPeer: (id: PeerId, signal: AbortSignal) => findFreshPeer(dht, targets, id, signal),
    });
  };
}

async function findFreshPeer(dht: KadDHT, targets: Map<string, number>, id: PeerId, signal: AbortSignal): Promise<string[]> {
  // The aggregate peer router always writes its winner to the peer store,
  // even with useCache=false. Read Kademlia directly so the resolver can
  // persist direct addresses now and circuits only after a successful dial.
  const key = id.toString();
  targets.set(key, (targets.get(key) ?? 0) + 1);
  try {
    for await (const event of dht.findPeer(id, { signal, useCache: false })) {
      if (event.name === 'FINAL_PEER' && event.peer.id.equals(id)) {
        return event.peer.multiaddrs.map(addr => addr.toString());
      }
    }
    return [];
  } finally {
    const count = targets.get(key) ?? 0;
    if (count > 1) targets.set(key, count - 1);
    else targets.delete(key);
  }
}
