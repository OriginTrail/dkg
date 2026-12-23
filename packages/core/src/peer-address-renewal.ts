/**
 * Keeps the addresses of connected peers current in a Core's peer store.
 *
 * libp2p's peer store notes when it first saw an address and leaves the
 * address out of every read once `maxAddressAge` (1 h by default) has passed.
 * Writing the same address again keeps the first time, and identify writes
 * that way. A Core would therefore answer a find-node request without an
 * address for a peer that has been connected to it for longer than that.
 *
 * An expired address cannot be read back, so this module remembers what each
 * peer announced through identify: the same addresses identify has stored, and
 * no others. It renews them when the peer first identifies itself, because
 * they may have been learned long before, and then again each time about half
 * the maximum age has passed. Addresses that came from elsewhere are not
 * renewed and expire as before.
 *
 * Only an address that is absent gets a new time, so a renewal takes two
 * writes. `peerStore.save` would do it in one, but it also drops the peer's
 * tags, protocols and metadata.
 *
 * Peers reached only through a relay are left out: while the peer store lists
 * a direct address for such a peer, the protocol router does not reuse its
 * relayed connection. For the same reason Edges do not run this at all.
 */
import type { Address, Libp2p, PeerId } from '@libp2p/interface';
import type { Multiaddr } from '@multiformats/multiaddr';
import { CoalescingRecurringTask } from './coalescing-recurring-task.js';

/** libp2p's own default for `peerStore.maxAddressAge`. */
const DEFAULT_MAX_ADDRESS_AGE_MS = 60 * 60_000;
/** Longest and shortest time between two looks for addresses that are due. */
const MAX_CHECK_INTERVAL_MS = 3 * 60_000;
const MIN_CHECK_INTERVAL_MS = 100;

type RenewalHost = Pick<Libp2p, 'peerStore' | 'getConnections' | 'addEventListener'>;

interface RenewedPeer {
  readonly peerId: PeerId;
  /** What the peer announced; unset for a peer that connected before the listener was attached. */
  addresses?: Address[];
  renewAt: number;
}

/** Renew the addresses of directly connected peers until `signal` aborts. */
export function startPeerAddressRenewal(
  host: RenewalHost,
  signal: AbortSignal,
  maxAddressAgeMs = DEFAULT_MAX_ADDRESS_AGE_MS,
): CoalescingRecurringTask {
  const peers = new Map<string, RenewedPeer>();
  const warn = (message: string, error: unknown): void => console.warn(
    `[${new Date().toISOString()}] ${message}: ${error instanceof Error ? error.message : String(error)}`,
  );

  const renew = async (peer: RenewedPeer): Promise<void> => {
    const stored = await host.peerStore.get(peer.peerId).catch((error: Error) => {
      // Deleted on purpose, e.g. after a failed network check: do not bring it back.
      if (error.name === 'NotFoundError') return undefined;
      throw error;
    });
    if (stored === undefined) return;
    const addresses = peer.addresses ?? stored.addresses.filter((address) => address.isCertified);
    if (addresses.length === 0) return;
    peer.addresses = addresses;
    const announced = new Set(addresses.map(({ multiaddr }) => storedAddress(peer.peerId, multiaddr)));
    await host.peerStore.patch(peer.peerId, {
      addresses: stored.addresses.filter(({ multiaddr }) => !announced.has(storedAddress(peer.peerId, multiaddr))),
    });
    // The peer has no announced address until this write succeeds. If the
    // second try fails too, the peer stays due and the next pass restores it.
    const restore = () => host.peerStore.merge(peer.peerId, { addresses });
    await restore().catch(restore);
    if (peer.addresses !== addresses) return; // identified itself meanwhile: still due
    // Spread, so that peers that connected together are not renewed together.
    peer.renewAt = Date.now() + maxAddressAgeMs * (0.4 + Math.random() * 0.1);
  };

  const task = new CoalescingRecurringTask({
    retryIntervalMs: Math.max(MIN_CHECK_INTERVAL_MS, Math.min(MAX_CHECK_INTERVAL_MS, maxAddressAgeMs / 20)),
    closingMessage: 'Peer address renewal stopped',
    onError: (error) => warn('Peer address renewal failed', error),
    runPass: async (passSignal) => {
      const connections = host.getConnections();
      const connected = new Set(connections.map(({ remotePeer }) => remotePeer.toString()));
      const direct = new Set(connections.filter(({ limits }) => limits == null).map(({ remotePeer }) => remotePeer.toString()));
      for (const key of peers.keys()) {
        if (!connected.has(key)) peers.delete(key);
      }
      // Listed before the first await: a peer that identifies itself during the pass is not in `connected`.
      const due = [...peers].filter(([key, { renewAt }]) => direct.has(key) && renewAt <= Date.now());
      let failures = 0;
      let lastError: unknown;
      for (const [, peer] of due) {
        if (passSignal.aborted) return;
        try {
          await renew(peer);
        } catch (error) {
          failures += 1;
          lastError = error;
        }
      }
      if (failures > 0) warn(`Could not renew the addresses of ${failures} connected peer(s), will retry`, lastError);
    },
  });

  host.addEventListener('peer:identify', ({ detail }) => {
    const { peerId, signedPeerRecord, listenAddrs } = detail;
    // The choice identify makes: the signed record if there is one.
    const addresses = (signedPeerRecord?.addresses ?? listenAddrs)
      .map((multiaddr) => ({ multiaddr, isCertified: signedPeerRecord !== undefined }));
    const key = peerId.toString();
    const peer = peers.get(key) ?? { peerId, renewAt: 0 };
    peer.addresses = addresses;
    peers.set(key, peer);
    if (peer.renewAt <= Date.now()) task.request();
  }, { signal });
  for (const { remotePeer } of host.getConnections()) {
    peers.set(remotePeer.toString(), { peerId: remotePeer, renewAt: 0 });
  }
  signal.addEventListener('abort', () => { void task.close(); }, { once: true });
  task.request();
  return task;
}

/** An address as the peer store keeps it: without a final `/p2p/<peer>` that names the peer itself. */
export function storedAddress(peerId: PeerId, address: Multiaddr): string {
  const suffix = `/p2p/${peerId.toString()}`;
  const text = address.toString();
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}
