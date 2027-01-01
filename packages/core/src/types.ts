export interface PeerId {
  toString(): string;
  toBytes(): Uint8Array;
}

export interface ProtocolMessage {
  protocolId: string;
  data: Uint8Array;
}

export interface EventBus {
  emit(event: string, data: unknown): void;
  on(event: string, handler: (data: unknown) => void): void;
  off(event: string, handler: (data: unknown) => void): void;
}

export interface DkgNetworkIdentity {
  /** Canonical genesis identifier from the selected network config. */
  genesisId?: string;
  /** Canonical hash/identifier for the active DKG network. */
  networkId: string;
  /** Effective chain id after network config and operator overrides resolve. */
  chainId?: string;
  /** Selected network config name, when known by the caller. */
  networkConfigName?: string;
}

export interface DKGNodeConfig {
  /** Multiaddr strings to listen on. Defaults to TCP + WS on random ports. */
  listenAddresses?: string[];
  /** Multiaddr strings to announce to the network (for nodes behind NAT/VPS with a public IP not bound to the interface). */
  announceAddresses?: string[];
  /**
   * Announce only the addresses a peer on a public network can dial: public
   * addresses and relay circuits. Loopback, private (RFC 1918), shared
   * (100.64/10), link-local and unique-local interface addresses stay out of
   * identify, the peer record and `multiaddrs`. Ignored when
   * `announceAddresses` is set: an explicit list is announced as given.
   * Default false.
   */
  announcePublicAddressesOnly?: boolean;
  /** DKG bootstrap peer multiaddrs (NOT public IPFS nodes). */
  bootstrapPeers?: string[];
  /** Enable mDNS for local peer discovery. Default: true. */
  enableMdns?: boolean;
  /** GossipSub context graph topics to subscribe to at startup. */
  contextGraphSubscriptions?: string[];
  /** Ed25519 private key bytes. Generated if absent. */
  privateKey?: Uint8Array;
  /** Data directory for persistent state. */
  dataDir?: string;
  /** Multiaddrs of relay nodes to connect to for NAT traversal. */
  relayPeers?: string[];
  /** Active network identity used to isolate DHT, GossipSub, and relay wire paths. */
  networkIdentity?: DkgNetworkIdentity;
  /**
   * Relay multiaddrs (or bare peer ids) declared by the OTHER DKG networks
   * bundled with this build. With a `networkIdentity`, the node refuses to dial
   * these peers, store their addresses, or accept their connections. Peers in
   * `relayPeers` are never refused for being on this static list, but a
   * `relayPeers` entry that FAILS the network-identity proof is refused like
   * any other peer (see `networkPeerIsolation`). Ignored without a
   * `networkIdentity`.
   */
  otherNetworkRelays?: readonly string[];
  /** Multiaddrs or bare peer ids exempt only from the static other-network
   * dial list. Protocol admission and dynamic identity-mismatch denials remain
   * authoritative. These peers are not selected as ordinary relays. */
  staticDialExemptions?: readonly string[];
  /**
   * Transport-level network peer isolation: with a `networkIdentity`, refuse
   * `otherNetworkRelays` and any peer that failed the network-identity proof
   * (configured `relayPeers` included) at the connection gater. Default true. `false` is the operator kill switch:
   * the node keeps exactly the pre-existing gater (the `/p2p-circuit` relay
   * path gate and the relay flap guard), and admission alone rejects other
   * networks' peers.
   */
  networkPeerIsolation?: boolean;
  /** Enable circuit relay server on this node (for nodes with public IPs). */
  enableRelayServer?: boolean;
  /**
   * Enable autoNAT service for automatic NAT status detection.
   * Default: true, but auto-disabled when relayPeers or enableRelayServer is
   * set (nodes that already know their NAT status don't need probing).
   */
  enableAutoNAT?: boolean;
  /**
   * Node deployment tier. Core nodes act as relays and GossipSub backbone.
   * Edge nodes are the typical deployment for personal agents behind NATs.
   * Default: 'edge'.
   */
  nodeRole?: 'core' | 'edge';
  /**
   * Single-knob capacity tuning for the Core Node relay server. Sets the
   * maximum number of simultaneous circuit-relay v2 reservations this
   * node will hold; HOP/STOP stream caps and the libp2p
   * connectionManager.maxConnections ceiling are derived from this value
   * at a 1:2 ratio (so capacity=1024 → 2048 streams + 2048 max conns).
   *
   * Default: 1024 (replaces the prior hardcoded 256 cap that bottlenecked
   * a Core Node at ~256 concurrent edge agents — too low for the
   * hundreds-to-thousands-of-agents trajectory). Operators can dial down
   * for resource-constrained hosts (e.g. a Raspberry Pi runs comfortably
   * at 256-512) or up for big iron.
   *
   * IGNORED when this node is not running a relay server (i.e. role !==
   * 'core' and enableRelayServer is false). The knob will log a warning
   * if set on an edge node so the misconfig is visible.
   *
   * IMPORTANT: bumping this above the host's `ulimit -n` will cause
   * silent peer rejections (EMFILE on socket()) once the connection
   * count grows. Recommended host fd limit: `max(4096, capacity × 4)`
   * (equivalently `max(4096, maxConnections × 2)` since
   * `maxConnections = capacity × 2`). The daemon emits a startup
   * warning if the soft limit is below this.
   *
   * Invalid values (0, negative, NaN, fractional, non-numeric) are
   * rejected at startup and the daemon falls back to the default with
   * an operator-facing warning.
   */
  relayServerCapacity?: number;
  /**
   * Number of relay reservations to hold in parallel when behind NAT.
   * The previous behavior (1) was a single point of failure: if the
   * sole reserved relay went unreachable, the edge dropped off the
   * network until the watchdog noticed and re-reserved. Holding 3 in
   * parallel gives N-2 tolerance — two relays can blink concurrently
   * and incoming dialers can still find a working circuit.
   *
   * Implementation: each `/p2p-circuit` listen address triggers a
   * separate reservation slot in libp2p's transport reservation store,
   * so this value translates to N duplicate `/p2p-circuit` entries in
   * `addresses.listen` paired with `reservationConcurrency: N` on the
   * circuit-relay transport so all slots are attempted in parallel
   * at startup. libp2p auto-renews each reservation 5 minutes before
   * expiry so no application-level renewal is needed.
   *
   * Default: 3. Capped at 16 (above which the failure-tolerance
   * benefit is marginal but the per-relay cost is real).
   *
   * IGNORED in two cases (with a startup warning when set explicitly):
   *   - No relayPeers configured (the node isn't behind NAT — nothing
   *     to multi-reserve against).
   *   - Node is itself a relay server (`enableRelayServer: true` or
   *     `nodeRole: 'core'`) — relay servers don't multi-reserve
   *     through other relays; that path falls back to the legacy
   *     single `/p2p-circuit` listener.
   *
   * Invalid values (0, negative, NaN, fractional, non-numeric, > 16)
   * fall back to the default with a warning.
   */
  relayReservationCount?: number;
  /** Opt in to spreading secondary relay dials while retaining the first listed relay. */
  relayReservationOrder?: 'listed' | 'spread';
  /**
   * DKG node-release identifier broadcast to peers via libp2p's
   * `identify` (`/ipfs/id/1.0.0`) handshake. When set, every peer that
   * dials or accepts a connection from this node learns the value.
   *
   * Wire mapping: this is forwarded into `createLibp2p({ nodeInfo:
   * { userAgent } })`, which libp2p's identify protocol then ships as
   * the `agentVersion` PB field and remote peers store under
   * `Peer.metadata.AgentVersion` (note: libp2p's chosen names — they're
   * unfortunately collision-prone with the DKG "agent" concept, hence
   * the rename to `nodeVersion` at every layer we control).
   *
   * Without this, libp2p falls back to its own default
   * (`js-libp2p/<version>`), which discriminates the libp2p toolkit
   * version but tells a remote operator nothing about which DKG node
   * release is running — leaving "what version is each peer running?"
   * unanswerable from the wire.
   *
   * Convention (set by `packages/cli/src/daemon/lifecycle.ts`):
   * `dkg/<semver>` — e.g. `dkg/10.0.0-rc.11`. Surfaced back to operators
   * via `/api/peer-info` and MCP `dkg_peer_info` under
   * `peerStore.nodeVersion`.
   */
  nodeVersion?: string;
  /**
   * libp2p peerStore: max age in ms before a stored multiaddr is
   * considered expired and must be re-fetched via peer routing. Forwarded
   * as `peerStore.maxAddressAge` into `createLibp2p`. A Core renews what
   * its directly connected peers announced before it gets that old.
   *
   * Default: undefined → libp2p default (3_600_000 = 1h). On small
   * networks where DHT lookups are flaky, operators may want to bump
   * this (e.g. 24h) so direct addresses survive longer and the dial
   * path doesn't fall back to circuit/DHT walks unnecessarily. Paired
   * with `peerStoreMaxPeerAgeMs` — bumping only one is partial.
   *
   * Invalid values (0, negative, NaN, fractional, non-numeric) fall
   * back to the upstream default with no warning (silently ignored).
   */
  peerStoreMaxAddressAgeMs?: number;
  /**
   * libp2p peerStore: max age in ms before a peer entry with no
   * multiaddrs is evicted entirely. Forwarded as `peerStore.maxPeerAge`
   * into `createLibp2p`.
   *
   * Default: undefined → libp2p default (21_600_000 = 6h). Paired
   * with `peerStoreMaxAddressAgeMs` — without bumping this, peer
   * entries themselves get evicted at 6h even if addresses live
   * longer.
   *
   * Invalid values (0, negative, NaN, fractional, non-numeric) fall
   * back to the upstream default with no warning.
   */
  peerStoreMaxPeerAgeMs?: number;
  /**
   * libp2p kad-DHT: how often the node queries its own PeerId to keep
   * its KAD-routing-table view warm. Forwarded as
   * `kadDHT.querySelfInterval` into the DHT service.
   *
   * Default: undefined → libp2p kad-DHT default. On small networks
   * this also functions as the practical republish cadence: a faster
   * interval keeps the local k-buckets fresh so other nodes' DHT
   * lookups for us succeed even when we haven't been directly dialled
   * in a while.
   *
   * Invalid values (0, negative, NaN, fractional, non-numeric) fall
   * back to the upstream default with no warning.
   */
  dhtQuerySelfIntervalMs?: number;
  // NOTE: `peerResolveTimeoutMs` was considered but intentionally NOT
  // exposed. Production callers (`connectToPeerId`, chat / routed
  // sends) always pass an explicit `perStepTimeoutMs` derived from
  // their own deadline budget, so a constructor default on the
  // `PeerResolver` would be a silent no-op for those paths. To
  // influence dial latency on small / sparse networks, bump the
  // caller-side timeout instead. Codex review of PR #698 rounds 1+2
  // caught this leak.
}

export type ConnectionTransport = 'direct' | 'relayed';

export interface ConnectionInfo {
  peerId: string;
  remoteAddr: string;
  transport: ConnectionTransport;
  direction: 'inbound' | 'outbound';
  openedAt: number;
}

export interface StreamHandler {
  (
    data: Uint8Array,
    peerId: PeerId,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array>;
}
