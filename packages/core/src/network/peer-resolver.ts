/**
 * PeerResolver — RFC 07 §3.
 *
 * Single in-process service every dial path consults before
 * `network.dialProtocol(peerId, …)`. Defined resolution order
 * (RFC 07 §3.1):
 *
 *   1. Active-connection cache — `network.getConnections(peerId)`.
 *      If a live conn exists the caller doesn't need any new addresses;
 *      we return its remote multiaddr and stop.
 *   2. DHT lookup — `network.findPeer(peerId)` with a per-step timeout.
 *   3. NetworkStateRegistry (RFC 04) — chain-anchored attestations.
 *      Stub in v1; populated when RFC 04 Phase 2 lands.
 *   4. Agent directory (agents-CG SPARQL) — preserves the chat-only
 *      `Messenger.ensureCircuitRelayAddress` behaviour we're replacing.
 *
 * Each step that finds addresses calls `network.addKnownAddresses` so
 * a subsequent `dialProtocol(peerId)` hits the transport's address
 * book without re-resolving. Returned list is deduplicated, ordered
 * freshest-first; callers should try in order and stop on first
 * successful dial. Never throws — every step's failure is caught and
 * the resolver falls through to the next.
 *
 * Note (Codex review feedback on PR #496): the previous draft included
 * a step 5 that emitted configured `bootstrapPeers` as candidate
 * addresses for the target peer. That was semantically wrong: a
 * bootstrap seed multiaddr names some seed peer (typically a
 * relay/curator), NOT the requested target. Returning it as a
 * candidate would either fail loudly (libp2p rejects the
 * `/p2p/<seed>`-vs-target peerId mismatch) or quietly mislead the
 * caller. Bootstrap is a libp2p-startup concern (`bootstrap({ list })`
 * peerDiscovery in `node.ts`), not a per-peer resolution concern;
 * step 5 has been removed.
 *
 * v1 implements `recordDialSuccess` / `recordDialFailure` /
 * `isHealthy` as stubs; address-health scoring is deferred to a
 * follow-up RFC.
 *
 * See also: `dkgv10-spec/production_mainnet/07_IN_PROCESS_PEER_RESOLVER.md`.
 */
import type {
  Network,
  PeerConnectionNetwork,
  NodeIdentity,
  Address,
  PeerConnectOpts,
} from './network.js';
import { createBoundedKeyedLimiter } from '../bounded-denial-logger.js';
import { MAX_REFRESH_DIAL_MS, DialHistory, PeerConnectionUnresolvedError, type PeerDialHistory } from './network.js';
import { startRequestAbortLifecycle } from '../request-abort-lifecycle.js';
import { resolveWithinAbort } from '../abort-boundary.js';
import type { NetworkStateRegistry } from './network-state-registry.js';

/**
 * Minimal interface PeerResolver needs from the agents-CG. Defined in
 * core so PeerResolver doesn't import from `packages/agent`. The
 * existing `DiscoveryClient.findAgentByPeerId` shape is wrapped at
 * the construction site (see `dkg-agent.ts`).
 */
export interface AgentDirectoryLookup {
  /**
   * Returns the relay multiaddr advertised for `peerId` in the agents
   * context graph, or `null` if none is recorded. The resolver
   * appends `/p2p-circuit/p2p/<peerId>` to construct the dialable form.
   *
   * Codex review feedback on PR #496 round 4: takes an optional
   * `opts.signal` so an in-flight SPARQL query can be cancelled when
   * the resolver's outer signal aborts. Without this, `resolve()`
   * still checks `signal.aborted` BEFORE step 4 starts, but once
   * `findRelayForPeer` is running a timed-out call would block until
   * the SPARQL request finished naturally — defeating the end-to-end
   * deadline guarantee for `connectToPeerId({ timeoutMs })` callers.
   * Implementations that can't cancel (e.g. legacy DiscoveryClient)
   * may ignore the signal; the contract is best-effort.
   */
  findRelayForPeer(
    peerId: NodeIdentity,
    opts?: { signal?: AbortSignal },
  ): Promise<Address | null>;
  /**
   * Optional richer lookup (PR feat/chain-agents-cg-phonebook).
   * When present, the resolver prefers this over `findRelayForPeer`
   * so it can pick up direct multiaddrs + freshness metadata. The
   * resolver falls back to `findRelayForPeer` if this returns null
   * or the implementation omits the method (older directories).
   *
   * Returns:
   *   - `null` if the peer is unknown to the directory.
   *   - `{ multiaddrs, relayAddress?, lastSeenMs? }` otherwise.
   *     `multiaddrs` may be empty if the agent only published a
   *     relay address; the resolver still uses the relay form in
   *     that case.
   *
   * Staleness filtering: the resolver only uses `multiaddrs` when
   * `lastSeenMs` is present AND within a two-sided window:
   *   - lower bound: `now - lastSeenMs <= staleThresholdMs`
   *     (default 24h) — old profiles drop their direct addresses.
   *   - upper bound: `lastSeenMs <= now + skewAllowance` (5min) —
   *     profiles with a future timestamp (clock skew or malicious)
   *     also drop their direct addresses. Without this gate a
   *     negative `now - lastSeenMs` trivially passes the lower
   *     bound, so dead multiaddrs would stay eligible forever
   *     (Codex PR #700 round 3).
   *
   * When `lastSeenMs` is missing (older agent profile, manual /
   * partial agents-CG entry without a heartbeat) the multiaddrs are
   * ignored — unknown freshness is treated as stale to keep the
   * phonebook conservative (Codex PR #700 round 2).
   *
   * `relayAddress` is still tried regardless, because even an old
   * relay address dialled via a circuit usually still works (the
   * relay itself is more long-lived than a NATed peer).
   */
  findAgentDialAddresses?(
    peerId: NodeIdentity,
    opts?: { signal?: AbortSignal },
  ): Promise<AgentDirectoryDialAddresses | null>;
}

export interface AgentDirectoryDialAddresses {
  /** Direct multiaddrs the agent has published via `dkg:multiaddr`. May be empty. */
  multiaddrs: Address[];
  /** Relay address (legacy `dkg:relayAddress`), if any. */
  relayAddress?: Address;
  /** Epoch ms of the agent's `dkg:lastSeen`. Undefined if the agent didn't publish one. */
  lastSeenMs?: number;
}

export interface PeerResolverDeps {
  network: Network;
  registry: NetworkStateRegistry;
  agentDirectory: AgentDirectoryLookup;
  /** Optional logger; defaults to silent except for serious errors. */
  logger?: PeerResolverLogger;
  /**
   * Optional default per-step timeout in ms. When set, this overrides
   * the built-in `DEFAULT_PER_STEP_TIMEOUT_MS` (5s) for every call to
   * `resolve()` that doesn't explicitly pass `opts.perStepTimeoutMs`.
   * Per-call values still take precedence over this default.
   *
   * NOTE: this option is intentionally NOT wired to operator config.
   * Production callers (`connectToPeerId`, chat / routed sends) always
   * pass an explicit `perStepTimeoutMs` derived from their own
   * deadline budget, so a constructor default would be a silent no-op
   * for those paths. It survives as a test-fixture surface. Codex
   * review of PR #698 round 2 caught the earlier operator wiring.
   *
   * Ignored when not a positive finite integer.
   */
  defaultPerStepTimeoutMs?: number;
  /**
   * Max age (ms) of an agent's `dkg:lastSeen` before its published
   * direct multiaddrs are ignored during step-4 resolution. Defaults
   * to 24h. Only applies to the richer `findAgentDialAddresses` code
   * path — when present, `relayAddress` is still tried regardless
   * (relays themselves outlive individual peer NAT bindings).
   */
  agentDirectoryStaleThresholdMs?: number;
}

export interface PeerResolverLogger {
  warn(msg: string): void;
  debug?(msg: string): void;
}

export interface ResolveOpts {
  /**
   * Skip the DHT lookup step. Used by callers that already know the
   * peer isn't in the routing table — e.g. cold-start `/api/connect`.
   */
  skipDht?: boolean;
  /**
   * Per-step timeout in ms; default 5_000. Caller is responsible for
   * the overall timeout budget across steps.
   */
  perStepTimeoutMs?: number;
  /** AbortSignal to cancel in-flight resolution. */
  signal?: AbortSignal;
}

export interface ConnectOpts extends ResolveOpts {
  /** Per-address cap used by the transport's ordered candidate walk. */
  candidateTimeoutMs?: number;
  /** Optional diagnostic sink for transport candidate selection. */
  log?: (message: string) => void;
  /** Optional ordered recovery for a peer with a trusted persisted address. */
  recovery?: {
    verifiedInitialAddress?: Address;
    initialTimeoutMs?: number;
    cachedTimeoutMs?: number;
    resolverTimeoutMs?: number;
  };
}

type DialOptions = PeerConnectOpts & Required<Pick<PeerConnectOpts, 'dialContext' | 'fallback'>>;

export type PeerConnectionOutcome =
  | { status: 'connected'; resolvedAddresses: Address[] }
  | { status: 'unresolved'; resolvedAddresses: [] };

const DEFAULT_PER_STEP_TIMEOUT_MS = 5_000;
const DEFAULT_AGENT_DIRECTORY_STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;
/**
 * Maximum acceptable clock-skew between this node and an agent
 * publishing its `dkg:lastSeen`. Anything more than this far in the
 * future is treated as malicious / broken and the multiaddrs are
 * dropped. Bounds the round-3 Codex finding where a future timestamp
 * (`Date.now() - futureTs < 0`) would silently pass the
 * "is less-than-or-equal-to threshold" gate and keep dead direct
 * addresses eligible indefinitely. 5 minutes covers reasonable NTP
 * drift between independent hosts without admitting attacks.
 */
const AGENT_DIRECTORY_CLOCK_SKEW_ALLOWANCE_MS = 5 * 60 * 1000;

const SILENT_LOGGER: PeerResolverLogger = {
  warn: () => undefined,
};

function supportsPeerConnection(network: Network): network is PeerConnectionNetwork {
  return typeof (network as { connectPeer?: unknown }).connectPeer === 'function';
}

/** Below 2 s, so that a caller with 10 s for several peers keeps the 8 s it needs to try the next one (`OWNER_SEARCH_CONNECT_MIN_MS`). */
const MAX_REFRESH_LOOKUP_MS = 1_500;

export class PeerResolver {
  private readonly network: Network;
  // Failed peers are often retried by several consumers at once. Spend at
  // most one uncached lookup per minute per peer, with bounded bookkeeping.
  private readonly reserveRefresh = createBoundedKeyedLimiter({
    intervalMs: 60_000, cacheMax: 4096, now: () => Date.now(),
  });
  private readonly registry: NetworkStateRegistry;
  private readonly agentDirectory: AgentDirectoryLookup;
  private readonly logger: PeerResolverLogger;
  private readonly defaultPerStepTimeoutMs: number;
  private readonly agentDirectoryStaleThresholdMs: number;

  constructor(deps: PeerResolverDeps) {
    this.network = deps.network;
    this.registry = deps.registry;
    this.agentDirectory = deps.agentDirectory;
    this.logger = deps.logger ?? SILENT_LOGGER;
    const override = deps.defaultPerStepTimeoutMs;
    this.defaultPerStepTimeoutMs =
      typeof override === 'number' &&
      Number.isFinite(override) &&
      Number.isInteger(override) &&
      override > 0
        ? override
        : DEFAULT_PER_STEP_TIMEOUT_MS;
    const stale = deps.agentDirectoryStaleThresholdMs;
    this.agentDirectoryStaleThresholdMs =
      typeof stale === 'number' &&
      Number.isFinite(stale) &&
      Number.isInteger(stale) &&
      stale > 0
        ? stale
        : DEFAULT_AGENT_DIRECTORY_STALE_THRESHOLD_MS;
  }

  /**
   * Resolve `peerId` to an ordered list of multiaddrs to attempt.
   * See class doc for the resolution order; never throws — failures
   * in one step proceed to the next.
   *
   * Cancellation: if `opts.signal` is set, every step checks
   * `signal.aborted` before running. An already-aborted signal
   * returns whatever's been accumulated so far (or `[]` if nothing
   * yet). Per-step timeouts are layered ON TOP of the outer signal,
   * not subordinated to it: each step that has its own timeout
   * (DHT today; future: registry, agents-CG) composes a step-local
   * `AbortSignal.any([opts.signal, AbortSignal.timeout(perStep)])`
   * so neither input is silently ignored.
   */
  async resolve(peerId: NodeIdentity, opts?: ResolveOpts): Promise<Address[]> {
    const accumulated: Address[] = [];
    const seen = new Set<string>();
    const append = (addrs: Address[]): void => {
      for (const a of addrs) {
        if (a && !seen.has(a)) {
          seen.add(a);
          accumulated.push(a);
        }
      }
    };

    // Codex feedback PR #499 round 3: callers thread a single
    // AbortSignal through all steps, but only step 2 (DHT) was
    // honouring it. After timeout, registry + agents-CG still ran
    // unbounded, so connectToPeerId({ timeoutMs }) could overrun the
    // deadline by the registry+SPARQL latency. The check below makes
    // every step short-circuit when the signal is aborted.
    const aborted = (): boolean => opts?.signal?.aborted === true;

    // Step 1: active-connection cache. Sub-millisecond. If a live
    // connection exists the caller will reuse it via libp2p
    // connection-deduplication; no need to walk further.
    //
    // Codex feedback on PR #496: `getConnections(peerId)` calls
    // `peerIdFromString(peerId)` under the hood (via LibP2PNetwork)
    // and that throws on a malformed peerId. The class doc-comment
    // promises `resolve()` never throws, so wrap step 1 in the same
    // best-effort handler the later steps use. A bad peerId then
    // falls through, every later step fails identically, and the
    // resolver returns []. Callers downstream (e.g. ProtocolRouter
    // and connectToPeerId) get a clean DIAL_FAILED / PEER_NOT_FOUND
    // instead of an unhandled exception.
    if (aborted()) return accumulated;
    try {
      const live = this.network.getConnections(peerId);
      if (live.length > 0) {
        append(live.map((c) => c.remoteAddr.toString()));
        return accumulated;
      }
    } catch (err) {
      this.logger.debug?.(`live-conn lookup for ${peerId} failed: ${errMsg(err)}`);
    }

    // Codex review (PR #496 round 6, peer-resolver.ts:205): the
    // returned `accumulated` list is the resolver's contract surface —
    // callers (and ProtocolRouter via the migration in PR #497) treat
    // a non-empty return as proof the peerStore is primed. Steps 2-4
    // therefore MUST only append an address after `addKnownAddresses`
    // has actually written it. The previous order (append → merge)
    // would on a peerStore failure leave the caller thinking
    // resolution succeeded while the bare peer-id dial silently
    // missed every address.
    const primeAndAppend = async (addrs: Address[], label: string) =>
      append(await this.primeRoutes(peerId, addrs, label));

    // Step 2: DHT lookup. Cheap for peers in the routing table;
    // expensive for cold peers. Skipped if caller asked or transport
    // doesn't support peer-routing.
    if (!opts?.skipDht && typeof this.network.findPeer === 'function') {
      if (aborted()) return accumulated;
      try {
        const timeoutMs = opts?.perStepTimeoutMs ?? this.defaultPerStepTimeoutMs;
        const dhtAddrs = await this.network.findPeer(peerId, {
          signal: lookupSignal(opts?.signal, timeoutMs), timeoutMs,
        });
        await primeAndAppend(dhtAddrs, 'DHT');
      } catch (err) {
        // DHT miss is the steady-state expectation for non-staked or
        // not-yet-discovered peers. Log at debug only.
        this.logger.debug?.(`DHT lookup for ${peerId} failed: ${errMsg(err)}`);
      }
    }

    // Step 3: NetworkStateRegistry (RFC 04). Stub in v1; the real
    // implementation can hit a database / mutex / SWM channel, so the
    // try/catch is the contract that protects callers from a transient
    // registry hiccup aborting the whole resolve() (and silently
    // skipping steps 4+).
    if (aborted()) return accumulated;
    try {
      const registryAddrs = await resolveWithinAbort(
        () => this.registry.lookup(peerId),
        opts?.signal,
      );
      if (registryAddrs) await primeAndAppend(registryAddrs, 'registry');
    } catch (err) {
      this.logger.debug?.(`registry lookup for ${peerId} failed: ${errMsg(err)}`);
    }

    // Step 4: agent-directory SPARQL fallback. Replaces the chat-only
    // Messenger.ensureCircuitRelayAddress path. Pass `opts.signal`
    // through so an in-flight SPARQL query honours the outer deadline
    // (Codex review feedback on PR #496 round 4).
    //
    // PR feat/chain-agents-cg-phonebook: prefer the richer
    // `findAgentDialAddresses` when the directory implementation
    // supports it — that returns direct multiaddrs + relay + lastSeen
    // for staleness filtering. Falls back to `findRelayForPeer` for
    // older directories.
    if (aborted()) return accumulated;
    try {
      let handledByRicher = false;
      if (typeof this.agentDirectory.findAgentDialAddresses === 'function') {
        const dial = await resolveWithinAbort(
          (signal) => this.agentDirectory.findAgentDialAddresses!(peerId, { signal }),
          opts?.signal,
        );
        if (aborted()) return accumulated;
        if (dial) {
          handledByRicher = true;
          // Codex review of PR #700 round 2: only use direct multiaddrs
          // when `lastSeenMs` is present AND within the freshness
          // window. Missing freshness = treat as stale (fall back to
          // relay only), so a profile without a `dkg:lastSeen`
          // heartbeat doesn't bypass the stale-data guard.
          //
          // Round 3: also require `lastSeenMs <= now + skewAllowance`.
          // Without the upper bound, a future timestamp (clock skew
          // OR malicious profile) makes `Date.now() - lastSeenMs`
          // negative, which trivially passes the lower-bound `<=
          // threshold` check, so a dead direct multiaddr stays
          // eligible indefinitely and forces repeated bad dials.
          const now = Date.now();
          const ls = dial.lastSeenMs;
          const isFresh =
            ls !== undefined &&
            ls <= now + AGENT_DIRECTORY_CLOCK_SKEW_ALLOWANCE_MS &&
            now - ls <= this.agentDirectoryStaleThresholdMs;
          if (isFresh && dial.multiaddrs.length > 0) {
            await primeAndAppend(dial.multiaddrs, 'agents-CG');
          }
          if (dial.relayAddress) {
            const circuitAddr = `${dial.relayAddress}/p2p-circuit/p2p/${peerId}`;
            await primeAndAppend([circuitAddr], 'agents-CG');
          }
        }
        // dial === null intentionally falls through to findRelayForPeer:
        // the interface contract documents that the resolver falls back
        // to the legacy lookup when the richer one returns null, so a
        // peer with only a legacy relay entry (e.g. profile pre-dates
        // the phonebook schema, or operator hasn't restarted onto the
        // PR yet) still resolves. Codex review of PR #700 caught this.
      }
      if (!handledByRicher) {
        const relay = await resolveWithinAbort(
          (signal) => this.agentDirectory.findRelayForPeer(peerId, { signal }),
          opts?.signal,
        );
        if (aborted()) return accumulated;
        if (relay) {
          const circuitAddr = `${relay}/p2p-circuit/p2p/${peerId}`;
          await primeAndAppend([circuitAddr], 'agents-CG');
        }
      }
    } catch (err) {
      this.logger.debug?.(`agents-CG lookup for ${peerId} failed: ${errMsg(err)}`);
    }

    return accumulated;
  }

  recordDialSuccess(_addr: Address): void {
    // v1: no-op. Address-health scoring is a follow-up RFC.
  }

  recordDialFailure(addr: Address, reason: string): void {
    this.logger.debug?.(`dial failure for ${addr}: ${reason}`);
  }

  isHealthy(_addr: Address): boolean {
    return true;
  }

  /**
   * Resolve and connect through one canonical boundary. Every production
   * resolver consumer uses this method so address ordering, relay preconnect,
   * cancellation, and identity fallback cannot drift between call sites.
   * Even an empty resolver result reaches the Network boundary so libp2p can
   * reuse peer-store identity information. The explicit outcome prevents a
   * genuine miss from being mistaken for a successful connection.
   */
  async connect(peerId: NodeIdentity, opts: ConnectOpts = {}): Promise<PeerConnectionOutcome> {
    const network = supportsPeerConnection(this.network) ? this.network : undefined;
    const dial: DialOptions = {
      signal: opts.signal, fallback: 'all', log: opts.log, candidateTimeoutMs: opts.candidateTimeoutMs,
      dialContext: network?.createDialHistory?.(peerId) ?? new DialHistory(),
    };
    return opts.recovery
      ? this.connectWithRecovery(peerId, opts, opts.recovery, network, dial)
      : this.resolveAndConnect(peerId, opts, network, dial);
  }

  /** The recovery strategy owns its ordered fast paths and final deadline. */
  private async connectWithRecovery(
    peerId: NodeIdentity,
    opts: ConnectOpts,
    recovery: NonNullable<ConnectOpts['recovery']>,
    network: PeerConnectionNetwork | undefined,
    options: DialOptions,
  ): Promise<PeerConnectionOutcome> {
    const { dialContext, signal, log } = options;
    const recoveryNetwork = network?.tryConnectRecoveryStage;
    if (network && recoveryNetwork) {
      if (signal?.aborted) throw new DOMException('Peer connection aborted', 'AbortError');
      if (this.network.getConnections(peerId).length > 0) {
        return { status: 'connected', resolvedAddresses: [] };
      }
      const tryStage = async (
        stage: Parameters<NonNullable<PeerConnectionNetwork['tryConnectRecoveryStage']>>[1],
      ): Promise<boolean> => {
        try {
          const succeeded = await recoveryNetwork.call(network, peerId, stage);
          if (signal?.aborted) throw new DOMException('Peer connection aborted', 'AbortError');
          return succeeded && this.network.getConnections(peerId).length > 0;
        } catch {
          if (signal?.aborted) throw new DOMException('Peer connection aborted', 'AbortError');
          return false;
        }
      };
      if (recovery.verifiedInitialAddress && await tryStage({
        kind: 'hint',
        address: recovery.verifiedInitialAddress, dialContext,
        signal,
        timeoutMs: recovery.initialTimeoutMs ?? 5_000,
        log,
      })) return { status: 'connected', resolvedAddresses: [] };
      if (await tryStage({
        kind: 'cached', dialContext,
        signal,
        timeoutMs: recovery.cachedTimeoutMs ?? 5_000,
        log,
      })) return { status: 'connected', resolvedAddresses: [] };

      if (signal?.aborted) throw new DOMException('Peer connection aborted', 'AbortError');
    }
    const lifecycle = startRequestAbortLifecycle(recovery.resolverTimeoutMs ?? 15_000, [opts.signal]);
    try {
      const outcome = await this.resolveAndConnect(peerId, opts, network, {
        ...options, signal: lifecycle.signal,
        ...(recoveryNetwork ? { fallback: 'relays', allowResolvedPrivateDirect: true } : {}),
      });
      if (lifecycle.signal.aborted) throw lifecycle.signal.reason;
      if (outcome.status === 'connected' && this.network.getConnections(peerId).length === 0) {
        if (outcome.resolvedAddresses.length === 0) {
          return { status: 'unresolved', resolvedAddresses: [] };
        }
        throw new PeerConnectionUnresolvedError('Peer connection was not observed');
      }
      return outcome;
    } catch (error) {
      if (lifecycle.signal.aborted) throw lifecycle.signal.reason;
      throw error;
    } finally {
      lifecycle.release();
    }
  }

  private async primeRoutes(
    peerId: NodeIdentity, routes: Address[], label: string,
    signal?: AbortSignal,
  ): Promise<Address[]> {
    if (!routes.length) return [];
    signal?.throwIfAborted();
    try {
      await this.network.addKnownAddresses(peerId, routes);
      return routes;
    } catch (error) {
      // One malformed multiaddr can invalidate an otherwise useful batch.
      this.logger.debug?.(`peerStore batch merge during ${label} for ${peerId} failed (${errMsg(error)}); retrying per-address`);
      const stored: Address[] = [];
      for (const route of routes) {
        signal?.throwIfAborted();
        try {
          await this.network.addKnownAddresses(peerId, [route]);
          stored.push(route);
        } catch (inner) {
          this.logger.debug?.(`peerStore per-addr merge during ${label} for ${peerId}/${route} failed: ${errMsg(inner)}`);
        }
      }
      return stored;
    }
  }

  private async freshRoutes(peerId: NodeIdentity, history: PeerDialHistory, opts: ConnectOpts, signal?: AbortSignal) {
    const network = this.network;
    if (opts.skipDht || !network.findPeer || signal?.aborted) return [];
    if (this.reserveRefresh(peerId) === undefined) return [];
    try {
      // Unlike ordinary resolution, a speculative retry always has a
      // deadline, even if the transport ignores the cancellation signal.
      const perStepMs = opts.perStepTimeoutMs && opts.perStepTimeoutMs > 0
        ? opts.perStepTimeoutMs : this.defaultPerStepTimeoutMs;
      const timeoutMs = Math.min(perStepMs, MAX_REFRESH_LOOKUP_MS);
      const find = network.findPeer.bind(network);
      const lookup = startRequestAbortLifecycle(timeoutMs, [signal]);
      try {
        return await resolveWithinAbort(async step => {
          const routes = await find(peerId, { signal: step, timeoutMs, useCache: false });
          const fresh = history.fresh(routes ?? []);
          // A circuit is only a hint until the transport sees the target.
          // Never poison the peer store with a failed relay reservation.
          const direct = fresh.filter(route => !route.includes('/p2p-circuit'));
          if (!direct.length) return fresh;
          const saved = new Set(await this.primeRoutes(peerId, direct, 'fresh DHT', step));
          return fresh.filter(route => route.includes('/p2p-circuit') || saved.has(route));
        }, lookup.signal) ?? [];
      } finally {
        lookup.release();
      }
    } catch (error) {
      this.logger.debug?.(`Fresh peer lookup for ${peerId} failed: ${errMsg(error)}`);
      return [];
    }
  }

  private async refreshConnection(
    peerId: NodeIdentity,
    opts: ConnectOpts,
    options: DialOptions,
    dial: (routes: Address[], policy: DialOptions) => Promise<PeerConnectionOutcome>,
    error: unknown,
  ): Promise<PeerConnectionOutcome | undefined> {
    const { signal } = options;
    const fresh = await this.freshRoutes(peerId, options.dialContext, opts, signal);
    signal?.throwIfAborted();
    if (fresh.length) {
      const attempt = startRequestAbortLifecycle(MAX_REFRESH_DIAL_MS, [signal]);
      const deadline = attempt.signal;
      try {
        const result = await resolveWithinAbort(() => dial(fresh, {
          ...options, phase: 'refresh', fallback: 'none', signal: deadline,
        }), deadline);
        if (!result) throw deadline.reason;
        return result;
      } catch (retry) {
        // Our own limit is not the caller's: say why the peer could not be reached.
        if (attempt.deadline.aborted && !signal?.aborted) {
          throw error instanceof PeerConnectionUnresolvedError
            ? new Error(`None of the addresses found for ${peerId} answered in time`, { cause: retry }) : error;
        }
        // Filtered or already-tried routes do not replace the original
        // transport error, including an honest empty-resolution outcome.
        if (signal?.aborted || !(retry instanceof PeerConnectionUnresolvedError)) throw retry;
      } finally {
        attempt.release();
      }
    }
    return undefined;
  }

  /** Shared resolution, transport call, and unresolved-error mapping. */
  private async resolveAndConnect(
    peerId: NodeIdentity,
    opts: ConnectOpts,
    network: PeerConnectionNetwork | undefined,
    options: DialOptions,
  ): Promise<PeerConnectionOutcome> {
    const { signal } = options;
    const addresses = await this.resolve(peerId, { ...opts, signal });
    if (signal?.aborted) throw new DOMException('Peer connection aborted', 'AbortError');
    if (!network) throw new Error('Network transport does not implement the peer-connection capability');
    const dial = async (routes: Address[], policy: DialOptions): Promise<PeerConnectionOutcome> => {
      // Third-party transports may still implement only the original flag.
      await network.connectPeer(peerId, routes, policy.fallback === 'all'
        ? policy : { ...policy, skipIdentityFallback: true });
      return { status: 'connected', resolvedAddresses: routes };
    };
    try {
      return await dial(addresses, options);
    } catch (error) {
      if (signal?.aborted) throw error;
      for (const address of addresses) options.dialContext.excludeFromRefresh(address);
      const refreshed = await this.refreshConnection(peerId, opts, options, dial, error);
      if (refreshed) return refreshed;
      if (!addresses.length && error instanceof PeerConnectionUnresolvedError) {
        return { status: 'unresolved', resolvedAddresses: [] };
      }
      throw error;
    }
  }
}

function lookupSignal(outer: AbortSignal | undefined, timeoutMs: number): AbortSignal | undefined {
  if (!(timeoutMs > 0)) return outer;
  const timeout = AbortSignal.timeout(timeoutMs);
  return outer ? AbortSignal.any([timeout, outer]) : timeout;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
