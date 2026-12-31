// SPDX-License-Identifier: Apache-2.0

/**
 * Module-scope timing / key-purpose constants extracted from evm-adapter.ts
 * during the structural split. Imported by evm-adapter-base.ts and the
 * per-domain holder modules. Pure values — no behaviour change.
 */

/**
 * Default TTL for re-resolving `RandomSampling` / `RandomSamplingStorage`
 * from the Hub. Matches the daemon auto-update poll cadence — small
 * enough that a missed `Hub.ContractChanged` event still self-heals
 * within ~5 min, large enough that the steady-state RPC overhead is
 * effectively zero (one extra `eth_call` every 5 min for the two
 * names, vs. the prover's per-tick reads). Override per-adapter via
 * `EVMAdapterConfig.randomSamplingHubRefreshMs`.
 */
export const DEFAULT_RANDOM_SAMPLING_HUB_REFRESH_MS = 5 * 60 * 1000;

/**
 * Hard ceiling for the best-effort live `getActiveProofingPeriodDurationInBlocks()`
 * read inside `getActiveProofPeriodStatus()`. The status read itself is one
 * `eth_call`; the duration probe is a sibling `eth_call` on the same provider
 * and should typically resolve in <100ms. If it hasn't returned in 2s the
 * provider is slow or hanging — fall back to `undefined` and let the prover
 * use the cached `existing.proofingPeriodDurationInBlocks` rather than
 * stalling the whole tick. Codex round 5 on PR #369.
 */
export const DURATION_PROBE_TIMEOUT_MS = 2000;

/**
 * Upper bound on the in-flight duration probe slot age. The single-flight
 * guard reuses a pending probe to bound RPC cardinality at 1, but if the
 * underlying `eth_call` never settles (hung provider, dropped websocket)
 * the slot would otherwise stay populated forever and suppress every
 * fresh probe. After this many ms we abandon the slot regardless and
 * let the next call start a new probe — capping leaked-handle growth
 * to one per `MAX_PROBE_AGE_MS` window instead of one per tick. Set
 * generously above `DURATION_PROBE_TIMEOUT_MS` so honest slow paths
 * (high RPC latency, congested chain) still benefit from single-flight.
 * Codex round 8 on PR #369.
 */
export const MAX_PROBE_AGE_MS = 30_000;

export const RPC_READ_STALL_TIMEOUT_MS = 4_000;

/**
 * Cap for a foreground request several callers share, on a node with one
 * endpoint. None of them can cancel it, so leaving it uncapped like their own
 * reads (#894) would bound it only by ethers' 300s FetchRequest expiry. The cap
 * includes the wait for local governor admission. With the default request
 * budget a full queue takes 256 / 10 = 25.6s, so a busy node still gets its
 * answer. A lower rate or a longer queue (`chain.rpcRequestBudget`) can take
 * longer than the cap; the reads then count as not answered.
 */
export const RPC_SHARED_READ_SINGLE_RPC_TIMEOUT_MS = 30_000;

/**
 * Per-endpoint cap for a live Context Graph authority read performed under the
 * agent's 2.5s fail-closed security deadline. The ordinary 4s point-read cap
 * cannot fail over before that caller deadline aborts the whole read, so a
 * stalled preferred endpoint would prevent every configured fallback from
 * being tried. Keep this comfortably below the outer deadline; single-RPC
 * nodes remain governed by that outer boundary rather than this transport cap.
 */
export const RPC_SECURITY_GATE_ATTEMPT_TIMEOUT_MS = 1_000;

/**
 * Per-attempt deadline for the configured-chainId identity gate owned by
 * ValidatedRpcEndpoint and enforced during provider acquisition.
 *
 * Deliberately ALWAYS capped: unlike the `pointRead` policy this does NOT
 * relax to uncapped on a single-RPC node (`resolveCapMs`,
 * rpc-failover-client.ts). The gate is a chain-IDENTITY probe running on a
 * SHARED single-flight, so #894's "do not truncate a legitimately long read"
 * trade does not transfer: uncapping it would leave the shared promise bounded
 * only by ethers' 300s FetchRequest expiry, with every concurrent caller
 * coalesced onto it and none able to cancel or start a fresh probe.
 *
 * Sized well above RPC_READ_STALL_TIMEOUT_MS because 4s was never measuring
 * chain latency. `admitAndObserveRpcAttempt` awaits `acquireActiveRequest()`
 * INSIDE `request.getUrlFunc` (rpc-request-transport.ts), so local governor
 * admission is spent inside this same window. Under
 * DEFAULT_RPC_REQUEST_GOVERNOR_POLICY a foreground request can queue for
 * maxQueueSize / maxRequestsPerSecond = 256 / 10 = 25.6s, and a background one
 * is additionally gated by startupJitterMs = 30s, so any cap at or below 30s
 * can fire on a perfectly healthy chain. 45s exceeds both, and stays below
 * CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS (60s) so that caller's
 * surfaced error label stays deterministic.
 */
export const CONFIGURED_CHAIN_ID_VALIDATION_TIMEOUT_MS = 45_000;

/**
 * How long the Context Graph name lookup still waits for the registry counter
 * of the other endpoints once more than half of them have answered. It reads
 * the counter several times: one endpoint that takes requests and never answers
 * would otherwise use up the whole time of the lookup, and nothing could be
 * registered until that endpoint is back.
 */
export const CONTEXT_GRAPH_NAME_HASH_LATE_COUNTER_WAIT_MS = 4_000;

/**
 * Preserve the legacy Context Graph registry scan span while using smaller,
 * RPC-safe pages. Kept outside the adapter base so the dedicated reverse-name
 * resolver can consume the budget without introducing a base/resolver module
 * cycle.
 */
export const CG_REGISTRY_DEFAULT_PAGE_SIZE = 2_000;
const CG_REGISTRY_LEGACY_PAGE_SIZE = 9_000;
const CG_REGISTRY_LEGACY_MAX_SCAN_PAGES = 1_500;

export const CG_REGISTRY_MAX_SCAN_PAGES = Math.ceil(
  (CG_REGISTRY_LEGACY_PAGE_SIZE * CG_REGISTRY_LEGACY_MAX_SCAN_PAGES) /
  CG_REGISTRY_DEFAULT_PAGE_SIZE,
);

/**
 * Most blocks one pass of the chain index climbs while it is behind and few
 * logs come in: the page the event lanes already ask the same endpoints for. A
 * pass also reads the head and two block hashes, so a narrower one would spend
 * most of its requests on those. The reader fits the range to each provider's
 * span cap.
 */
export const CHAIN_INDEX_CATCH_UP_BLOCKS = 9_000;

/**
 * TTL (ms) for the `RpcFailoverClient` endpoint-stickiness "primary re-probe"
 * cadence (Mechanism B, #1340 retry residual + #1337 policy-read fail-close).
 * Once a read/write has failed over to a backup, the client prefers that
 * last-good backend for subsequent ops, but re-probes the CONFIGURED PRIMARY at
 * most once every `STICKY_PREFERRED_TTL_MS` of degraded operation (bounded to one
 * re-stall per window) so a recovered primary resumes automatically. Chosen at
 * 30s: comfortably spans #1340's seconds-long CG-register recovery burst and
 * #1337's back-to-back policy-read burst, while keeping the steady-state
 * re-probe cost to one extra primary attempt per 30s. Deliberately equal to the
 * hub-rotation poll cadence — but the poller's head probe is `skipPreferred`
 * (preference-transparent), so the two never interfere. Overridable per-client
 * via the constructor stickiness options (used by tests) and killable via
 * `DKG_DISABLE_RPC_STICKINESS=1`.
 */
export const STICKY_PREFERRED_TTL_MS = 30_000;

/**
 * Deadline for one physical WIDE `eth_getLogs` request (the
 * `evm-adapter-events.ts` `queryFilter` scans, which run over
 * `[fromBlock ?? 0, toBlock]` — up to the event poller's 9,000-block window,
 * fitted per provider to its eth_getLogs span cap by `readAdaptiveEvmLogRange`).
 * These legitimately take tens of seconds on a busy/slow chain, so the 4s
 * `RPC_READ_STALL_TIMEOUT_MS` point-read cap would abort a healthy scan and
 * fail it over across every endpoint → spurious `RPC_ENDPOINTS_EXHAUSTED`
 * (which, in the poller, escapes before the cursor advances → a permanent
 * stall). 30s still hard-bounds a genuinely hung backend on a multi-RPC node;
 * the events scan resolves it via the `wideLogScan` ReadPolicy in
 * `resolveCapMs` (rpc-failover-client.ts), so single-RPC stays uncapped (#894).
 * The background watchdog scans (the chain-index tick and Hub rotation poll)
 * apply it to every physical request on every node, so a hung backend cannot
 * wedge a one-RPC node either. Larger than `KA_HIGH_WATER_PAGE_TIMEOUT_MS`
 * (15s) because that bounds smaller 2,000-block pages, whereas this covers the
 * wider 9,000-block poller window on a provider without a span cap.
 */
export const RPC_LOG_SCAN_TIMEOUT_MS = 30_000;

export const RPC_TRANSACTION_POPULATION_ATTEMPT_TIMEOUT_MS = 10_000;

export const RPC_BROADCAST_ATTEMPT_TIMEOUT_MS = 10_000;

export const RPC_RECEIPT_ATTEMPT_TIMEOUT_MS = 5_000;

export const RPC_RECEIPT_POLL_INTERVAL_MS = 2_000;

export const RPC_RECEIPT_TIMEOUT_MS = 600_000;
export const MIN_RPC_RECEIPT_TIMEOUT_MS = 1_000;
export const DEFAULT_FINALITY_CONFIRMATIONS = 1;

/**
 * Blocks below the chain tip that this node treats as reorg-safe.
 *
 * Lives here, in the leaf constants module, because BOTH the Context Graph
 * registry scan and the authority index's durable cursor need it, and the
 * authority-index reader cannot import it from `evm-adapter-base` — that module
 * imports the reader.
 */
export const CG_REGISTRY_REORG_BUFFER_BLOCKS = 50;

/** Blocks per `eth_getLogs` page of the marketplace's buyer scans; the reader fits a page to each RPC's span cap. */
export const BUYER_SCAN_PAGE_BLOCKS = 10_000;

/**
 * Normalize the operator-selected finality depth — the node's SINGLE definition
 * of chain finality, not a write-side knob.
 *
 * Standard EVM semantics apply: the receipt's own canonical block is
 * confirmation 1, so a value of 1 makes the receipt eligible immediately
 * after inclusion. An omitted value defaults to 1.
 *
 * Besides mined-receipt finality and recovery proof snapshots, this same depth
 * selects the anchor for the Context Graph authority index, named-CG
 * resolution and the RFC-64 precommits (see evm-finality-anchor.ts). Raising it
 * therefore buys reorg resistance on the write side AND delays how quickly a
 * newly registered Context Graph becomes authoritative on this node.
 */
export function resolveFinalityConfirmations(value: unknown): number {
  if (value === undefined) return DEFAULT_FINALITY_CONFIRMATIONS;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error('chain.finalityConfirmations must be an integer >= 1');
  }
  return value;
}

/** Head height at which a receipt has the selected confirmation depth. */
export function requiredHeadBlockForReceipt(
  receiptBlockNumber: number,
  confirmations: number,
): number {
  return receiptBlockNumber + confirmations - 1;
}

/** Canonical state block selected by the same confirmation-depth policy. */
export function confirmedStateBlockAtHead(
  latestBlockNumber: number,
  confirmations: number,
): number | null {
  const blockNumber = latestBlockNumber - confirmations + 1;
  return blockNumber >= 0 ? blockNumber : null;
}

/** Default an omitted deadline, but reject every explicitly invalid value. */
export function resolveReceiptTimeoutMs(value: unknown): number {
  if (value === undefined) return RPC_RECEIPT_TIMEOUT_MS;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_RPC_RECEIPT_TIMEOUT_MS) {
    throw new Error(`chain.receiptTimeoutMs must be a finite number >= ${MIN_RPC_RECEIPT_TIMEOUT_MS}`);
  }
  return Math.floor(value);
}

/**
 * Bounded "retry the whole endpoint set" for the BROADCAST phase (S2). After a
 * full per-endpoint broadcast pass exhausts with a retryable error (e.g. a brief
 * window where ALL endpoints 429), `sendSignedTransactionAndWait` re-broadcasts
 * the SAME already-signed/already-WAL-checkpointed tx up to this many extra full
 * passes, with `RPC_ENDPOINT_SET_RETRY_BACKOFF_MS` between passes, before
 * surfacing `RPC_ENDPOINTS_EXHAUSTED`. Default `1` (one extra pass) keeps the
 * "ride out a brief all-down blip" property without per-endpoint latency; `0`
 * fails fast on the first full-pass exhaustion. Re-broadcasting the identical
 * signed tx is idempotent (`isKnownTransactionError`), so this cannot double-
 * submit or change the nonce — it is scoped to broadcast ONLY (receipt waiting
 * owns its own deadline), so total lock-hold stays bounded.
 */
export const RPC_ENDPOINT_SET_RETRIES = 1;

export const RPC_ENDPOINT_SET_RETRY_BACKOFF_MS = 500;

/**
 * Bounded retries for the PRE-SIGN transaction-preparation phase after every
 * configured RPC endpoint reports a transient transport or throttle error.
 * No nonce is reserved and no transaction exists during this loop, so a full
 * endpoint-set retry is safe. The exponential delay lets shared public RPC
 * quotas reset without exposing a terminal publisher failure.
 */
export const RPC_PREPARATION_ENDPOINT_SET_RETRIES = 8;

export const RPC_PREPARATION_ENDPOINT_SET_RETRY_BACKOFF_MS = 2_000;

export const RPC_PREPARATION_ENDPOINT_SET_RETRY_BACKOFF_MAX_MS = 30_000;

export const ADMIN_KEY_PURPOSE = 1;

export const OPERATIONAL_KEY_PURPOSE = 2;

/**
 * TTL (ms) for the per-operational-wallet funding cache used by funding-aware
 * publish signer selection (`nextAuthorizedSigner`). Short enough that a
 * just-funded wallet is picked up quickly and a draining wallet self-corrects,
 * long enough that a sequential bulk "Publish All" loop reuses one
 * native+TRAC balance read per wallet instead of re-reading on every iteration.
 */
export const PUBLISHER_FUNDING_CACHE_TTL_MS = 15_000;

/**
 * GH#1574 — how long a caller may wait for, or hold, a per-wallet transaction
 * lane before the serializer says so. Below this, same-wallet queueing is
 * ordinary and uninteresting.
 */
export const TX_SERIALIZER_OBSERVE_AFTER_MS = 30_000;

/**
 * Repeat cadence once a wait or hold is being reported. Caps a two-hour wedge
 * at roughly 120 lines per wallet — unmissable in a log, not a flood.
 */
export const TX_SERIALIZER_OBSERVE_INTERVAL_MS = 60_000;

/**
 * Minimum silence interval before routing treats a signer lane as stalled.
 * This is an observation policy, not a transaction deadline: it neither
 * cancels the holder nor changes any RPC timeout. Meaningful write-stage
 * progress refreshes the interval, so this value does not duplicate the V10
 * retry/poll topology.
 */
export const TX_SERIALIZER_NO_PROGRESS_STALL_AFTER_MS = 10 * 60 * 1_000;

/**
 * Keep a receipt wait healthy through its configured inclusive deadline while
 * retaining a useful minimum for adapters configured with a very short receipt
 * timeout. The `+ 1` makes the boundary unambiguous.
 */
export function resolveTxSerializerStallAfterMs(
  receiptTimeoutMs: number,
): number {
  return Math.max(receiptTimeoutMs, TX_SERIALIZER_NO_PROGRESS_STALL_AFTER_MS) + 1;
}

/**
 * Contract names deliberately EXCLUDED from the `resolvedContractAddressCache`
 * address memo (#1583 — the 100-KA publish-burst RPC read amplifier that funnels
 * ~150-250 redundant `Hub.getContractAddress` eth_calls through the chain RPC).
 * The memo caches a resolved proxy address to skip that read, but two families
 * MUST always resolve fresh:
 *
 *   - `RandomSampling` / `RandomSamplingStorage` — already owned by
 *     `randomSamplingPairCache`, which uses a deliberately SHORTER TTL
 *     (`randomSamplingHubRefreshMs`) as a missed-rotation backstop for the
 *     read-only prover paths plus its own `invalidateRandomSamplingPair()`
 *     lifecycle. Its loader calls `resolveContract`, so memoizing these addresses
 *     in the 1h memo would shadow that shorter backstop (and is redundant with
 *     the pair cache).
 *
 *   - `PublishingConviction` / `ShardingTable` / `DKGStakingConvictionNFT` — these
 *     three are resolved per-call (not lazy-bound) on COLD paths only: the PCA UI
 *     `version()`/`clearAgentsSupported` gate (evm-adapter-conviction.ts:610), the
 *     `listDesignatableNodes` logic read (itself behind a 30s cache), and the
 *     one-shot conviction-NFT provisioning write (evm-adapter-identity.ts:350).
 *     They are NOT excluded for a correctness reason — the round-2 unconditional
 *     rotation flush (`applyHubRotationEventName`) would self-heal them on an
 *     observed rotation exactly like the memoized names — but because memoizing a
 *     cold path saves ~nothing, keeping them fresh-every-call is a zero-cost strict
 *     non-regression (identical to pre-#1583). Excluding them also keeps this list
 *     as documentation of "which names the memo intentionally skips."
 *
 * NOTE on the two ACK-verify-floor contracts, `IdentityStorage` and
 * `ShardingTableStorage`, which ARE memoized (not excluded): both are on the
 * per-ACK hot path (`verifyACKIdentityDetailed` resolves both on every ACK, so a
 * 100-KA burst re-resolved each ~once per ACK ≈ hundreds of redundant Hub reads),
 * and both are security-sensitive only in their RESULTS — `keyHasPurpose` (key
 * revoked) and `nodeExists` (node left the table), which are NEVER cached and so
 * stay live within a single ACK regardless of this memo. The only thing memoized
 * is the proxy ADDRESS, which changes only on a Hub re-registration of the
 * contract itself (a rare, coordinated migration — NOT a key revocation or a
 * table exit). Any OBSERVED such rotation of EITHER flushes the whole memo
 * immediately: `applyHubRotationEventName` calls `resolvedContractAddressCache`
 * `.invalidateAll()` unconditionally on every Hub rotation event (round-2 fix —
 * this is what covers ShardingTableStorage, which has no lazy binding and so no
 * `HUB_BINDING_INVALIDATORS` entry). The only residual — a poller-MISSED contract
 * rotation of either — is bounded to `RESOLVE_CONTRACT_ADDRESS_MEMO_TTL_MS` (30s,
 * the staleness the codebase already accepts for the sibling `listDesignatableNodes`
 * read), across a compound edge (rare contract rotation × rare poller miss × ≤30s).
 * Memoizing these two is a deliberate reversal of the first cut's ShardingTableStorage
 * exclusion (review of PR #1615): excluding it while memoizing its ACK-path twin
 * IdentityStorage was inconsistent and left ~half of ACK-verify address
 * amplification uncut.
 */
export const RESOLVE_CONTRACT_ADDRESS_MEMO_EXCLUDED = new Set<string>([
  'RandomSampling',
  'RandomSamplingStorage',
  'PublishingConviction',
  'ShardingTable',
  'DKGStakingConvictionNFT',
]);

/**
 * TTL for the `resolvedContractAddressCache` address memo. Deliberately SHORT
 * (30s) rather than the 1h `PREFLIGHT_TTL_MS` (review of PR #1615): it matches
 * the staleness the codebase ALREADY accepts for the same class of read — the
 * `listDesignatableNodes` sharding-table cache is 30s (evm-adapter-conviction.ts)
 * — and it bounds the only residual risk of memoizing a contract address (a Hub
 * contract-rotation the event poller MISSES → a memoized-stale address, e.g.
 * IdentityStorage behind ACK `keyHasPurpose`) to ≤30s instead of ≤1h, while a
 * publish burst (seconds–minutes) still resolves each contract from ~1 read
 * instead of ~150. Observed rotations still invalidate immediately via the
 * unconditional flush in `applyHubRotationEventName`; contract rotation is itself
 * a rare coordinated migration event.
 *
 * Exported (not a class member) so the memo unit test can couple its TTL-backstop
 * assertion to the production value without widening the adapter's protected
 * surface — the same idiom already used for `decodeConvictionCostCovered` and the
 * `CG_REGISTRY_*` consts. (Review of PR #1615, round-2.)
 */
export const RESOLVE_CONTRACT_ADDRESS_MEMO_TTL_MS = 30_000;
