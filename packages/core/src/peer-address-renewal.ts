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
 * no others. It renews them after each announcement, because the peer store
 * may have learned them long before, and then again each time about half the
 * maximum age has passed. Addresses that came from elsewhere are not renewed
 * and expire as before.
 *
 * Only an address that is absent gets a new time, so a renewal takes two
 * writes. `peerStore.save` would do it in one, but it also drops the peer's
 * tags, protocols and metadata. The read and both writes run under the lock
 * the peer store takes for each of its own writes to a peer, so a renewal does
 * not undo what identify or a lookup stores at the same time. libp2p has no
 * public way to hold that lock. If a new version moves it, the renewal says so
 * and leaves the addresses to expire.
 *
 * Peers reached only through a relay are left out: while the peer store lists
 * a direct address for such a peer, the protocol router does not reuse its
 * relayed connection. For the same reason Edges do not run this at all.
 */
import type { Address, IdentifyResult, PeerId } from '@libp2p/interface';
import type { Multiaddr } from '@multiformats/multiaddr';
import { CoalescingRecurringTask } from './coalescing-recurring-task.js';

/** libp2p's own default for `peerStore.maxAddressAge`. */
const DEFAULT_MAX_ADDRESS_AGE_MS = 60 * 60_000;
/** Longest and shortest time between two looks for addresses that are due. */
const MAX_CHECK_INTERVAL_MS = 3 * 60_000;
const MIN_CHECK_INTERVAL_MS = 100;

type Announcement = Pick<IdentifyResult, 'peerId' | 'listenAddrs' | 'signedPeerRecord'>;

/** The parts of a libp2p node the renewal uses. */
interface RenewalHost {
  readonly peerStore: unknown;
  getConnections(): ReadonlyArray<{ readonly remotePeer: PeerId; readonly limits?: object }>;
  addEventListener(type: 'peer:identify', listener: (event: CustomEvent<Announcement>) => void): void;
}

/** What libp2p's peer store works on inside. Its reads and writes take no lock of their own. */
interface InnerPeerStore {
  getWriteLock(peerId: PeerId): Promise<() => void>;
  load(peerId: PeerId): Promise<{ addresses: Address[] }>;
  patch(peerId: PeerId, data: { addresses: Address[] }): Promise<unknown>;
  merge(peerId: PeerId, data: { addresses: Address[] }): Promise<unknown>;
}

/** Addresses by the text of `storedAddress`. */
type AddressSet = ReadonlyMap<string, Address>;

interface RenewedPeer {
  readonly peerId: PeerId;
  /** What the peer announced last; unset for a peer that connected before the listener was attached. */
  announced?: AddressSet;
  /** What the last renewal wrote. */
  written?: AddressSet;
  renewAt: number;
}

/** Renew the addresses of directly connected peers until the returned task is closed. */
export function startPeerAddressRenewal(
  host: RenewalHost,
  maxAddressAgeMs = DEFAULT_MAX_ADDRESS_AGE_MS,
): CoalescingRecurringTask | undefined {
  const warn = (message: string): void => console.warn(`[${new Date().toISOString()}] ${message}`);
  const store = readInnerPeerStore(host.peerStore);
  if (store === undefined) {
    warn('Peer address renewal is off: this version of libp2p keeps its peer store lock elsewhere');
    return undefined;
  }
  const peers = new Map<string, RenewedPeer>();

  const renew = async (peer: RenewedPeer, signal: AbortSignal): Promise<void> => {
    const { peerId } = peer;
    // Taken without the signal, which would also end the lock while the writes still run.
    const release = await store.getWriteLock(peerId);
    try {
      const stored = await store.load(peerId).catch((error: Error) => {
        // Deleted on purpose, e.g. after a failed network check: do not bring it back.
        if (error.name === 'NotFoundError') return undefined;
        throw error;
      });
      if (stored === undefined || signal.aborted) return;
      const announced = peer.announced ??= addressSet(peerId, stored.addresses.filter(({ isCertified }) => isCertified));
      // An address that a renewal wrote just before the peer withdrew it goes too.
      const others = [...addressSet(peerId, stored.addresses)]
        .filter(([text]) => !announced.has(text) && !peer.written?.has(text));
      await store.patch(peerId, { addresses: others.map(([, address]) => address) });
      // If this fails, the peer stays due and the next pass restores its addresses.
      await store.merge(peerId, { addresses: [...announced.values()] });
      peer.written = announced;
      if (peer.announced !== announced) return; // identified itself meanwhile: still due
      // Spread, so that peers that connected together are not renewed together.
      peer.renewAt = Date.now() + maxAddressAgeMs * (0.4 + Math.random() * 0.1);
    } finally {
      release();
    }
  };

  const task = new CoalescingRecurringTask({
    retryIntervalMs: Math.max(MIN_CHECK_INTERVAL_MS, Math.min(MAX_CHECK_INTERVAL_MS, maxAddressAgeMs / 20)),
    closingMessage: 'Peer address renewal stopped',
    onError: (error) => warn(`Peer address renewal failed: ${errorText(error)}`),
    runPass: async (signal) => {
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
        if (signal.aborted) return;
        try {
          await renew(peer, signal);
        } catch (error) {
          failures += 1;
          lastError = error;
        }
      }
      if (failures > 0) warn(`Could not renew the addresses of ${failures} connected peer(s), will retry: ${errorText(lastError)}`);
    },
  });

  host.addEventListener('peer:identify', ({ detail: { peerId, signedPeerRecord, listenAddrs } }) => {
    // The choice identify makes: the signed record if there is one. With
    // neither it leaves the stored addresses as they are.
    if (signedPeerRecord === undefined && listenAddrs.length === 0) return;
    const key = peerId.toString();
    const peer: RenewedPeer = peers.get(key) ?? { peerId, renewAt: 0 };
    peer.announced = addressSet(peerId, (signedPeerRecord?.addresses ?? listenAddrs)
      .map((multiaddr) => ({ multiaddr, isCertified: signedPeerRecord !== undefined })));
    peer.renewAt = 0;
    peers.set(key, peer);
    task.request();
  });
  for (const { remotePeer } of host.getConnections()) {
    peers.set(remotePeer.toString(), { peerId: remotePeer, renewAt: 0 });
  }
  task.request();
  return task;
}

/** The store behind libp2p's public peer store, or undefined if it is not built as expected. */
function readInnerPeerStore(peerStore: unknown): InnerPeerStore | undefined {
  const store = (peerStore as { store?: Partial<InnerPeerStore> } | undefined)?.store;
  const complete = [store?.getWriteLock, store?.load, store?.patch, store?.merge].every((method) => typeof method === 'function');
  return complete ? store as InnerPeerStore : undefined;
}

function addressSet(peerId: PeerId, addresses: Address[]): AddressSet {
  return new Map(addresses.map((address) => [storedAddress(peerId, address.multiaddr), address]));
}

/** An address as the peer store keeps it: without a final `/p2p/<peer>` that names the peer itself. */
export function storedAddress(peerId: PeerId, address: Multiaddr): string {
  const suffix = `/p2p/${peerId.toString()}`;
  const text = address.toString();
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
