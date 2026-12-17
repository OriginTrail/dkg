/**
 * Build the `relay` block of the `/api/status` response.
 *
 * Extracted to its own pure function so the response shape can be unit-tested
 * without standing up a full daemon. Consumers can read the node role from
 * `isCore` and check `reservationCapacity` for live stats on either role.
 *
 * Inputs are deliberately structural rather than `agent`/`config` references
 * so the function has no transitive imports — the test file pulls in nothing
 * heavier than this module.
 */

/** Shape from `DKGNode.getRelayStats()` (subset we surface in /api/status). */
export interface RelayStatsSubset {
  capacity: number;
  reservationCount: number;
  activeCircuits: number;
  bytesIn: bigint;
  bytesOut: bigint;
}

export interface BuildRelayStatusBlockOpts {
  /** The configured node role, independent of any relay override. */
  isCore: boolean;
  /** Null when the relay server is disabled or still starting. */
  relayStats: RelayStatsSubset | null;
  /**
   * Best-known NAT status from `daemonState.natStatus`. Defaults to
   * `'unknown'` until a future AutoNAT-driven boot self-probe populates it
   * with `'public'` or `'private'`. Operators alerting on
   * `isCore && natStatus === 'private'` get a true-positive signal once
   * that hook lands; today it's a defensive default.
   */
  natStatus: 'public' | 'private' | 'unknown';
  /**
   * Runtime-advertised multiaddrs from `libp2p.getMultiaddrs()`. This can
   * include relay circuit and announced addresses, so it is intentionally not
   * exposed as the bound listen socket set.
   */
  advertisedAddresses: string[];
  /**
   * Operator-configured `announceAddresses` (from DkgConfig). Multiaddrs the
   * daemon advertises to peers when its local interface IP isn't the
   * public-routable one (VPS / cloud / NAT64 cases).
   */
  configuredAnnounceAddresses: string[];
}

/**
 * Response-block shape. Documented here so consumers can import the type
 * directly rather than redeclaring it on the client side.
 */
export interface RelayStatusBlock {
  /** True for a Core node, even when its relay server is disabled. */
  isCore: boolean;
  /** Reservations currently held, or zero when stats are unavailable. */
  reservationsHeld: number;
  /** Operator-configured `maxReservations`, or null when stats are unavailable. */
  reservationCapacity: number | null;
  /** Currently active forwarded circuits, or null when stats are unavailable. */
  activeCircuits: number | null;
  /**
   * Total bytes received on HOP+STOP relay-server streams since the relay
   * started. Stringified BigInt — `JSON.stringify` throws on raw bigint and
   * `Number(b)` silently truncates past 2^53, which a busy long-uptime
   * relay can reach in a few weeks. Null when stats are unavailable.
   */
  bytesIn: string | null;
  /** Counterpart to `bytesIn` for departing bytes. */
  bytesOut: string | null;
  natStatus: 'public' | 'private' | 'unknown';
  advertisedAddresses: string[];
  configuredAnnounceAddresses: string[];
}

export function buildRelayStatusBlock(opts: BuildRelayStatusBlockOpts): RelayStatusBlock {
  const { isCore, relayStats, natStatus, advertisedAddresses, configuredAnnounceAddresses } = opts;
  return {
    isCore,
    reservationsHeld: relayStats?.reservationCount ?? 0,
    reservationCapacity: relayStats?.capacity ?? null,
    activeCircuits: relayStats?.activeCircuits ?? null,
    bytesIn: relayStats ? relayStats.bytesIn.toString() : null,
    bytesOut: relayStats ? relayStats.bytesOut.toString() : null,
    natStatus,
    advertisedAddresses,
    configuredAnnounceAddresses,
  };
}
