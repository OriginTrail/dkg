// SPDX-License-Identifier: Apache-2.0

/**
 * Configuration + contract-cache shapes for the EVM chain adapter,
 * plus the `formatProviderContext` log-context helper, extracted from
 * evm-adapter.ts. Bodies are a 1:1 move from the original module.
 */
import { Contract } from 'ethers';
import type { ApprovalPolicy, ContextGraphRegistryScanCursorStore } from './chain-adapter.js';
import type { ContextGraphAuthorityHistoryStore } from './context-graph-authority-history.js';
import type { ContextGraphAuthorityIndexStore } from './context-graph-authority-index-checkpoint.js';
import type { ContextGraphAuthorityIndexBootstrap } from './context-graph-authority-index-snapshot.js';
import type { ChainEventLogStore } from './chain-index/index.js';
import type { ChainEventLogBindingSource } from './chain-event-log-binding.js';
import type { EventScanFile } from './incremental-event-scan.js';
import type { RpcRequestAdmission } from './rpc-request-transport.js';
import type { OperationalSignerSource } from './evm-signer.js';

export interface EVMAdapterBaseConfig {
  rpcUrl: string;
  rpcUrls?: string[];
  /** Process-shared transport budget injected by the daemon composition root. */
  rpcRequestAdmission?: RpcRequestAdmission;
  /** Share when adapters write on behalf of the same node. */
  signerWrites?: import('./signer-write-state.js').SignerWriteRegistry;
  /**
   * Public RPC endpoints safe to hand to browser wallets for
   * `wallet_addEthereumChain`. These are intentionally separate from
   * rpcUrl/rpcUrls, which may be private operator/provider endpoints.
   */
  walletRpcUrls?: string[];
  hubAddress: string;
  /** Optional TRAC token contract override. When omitted, resolve from Hub.Token. */
  tokenAddress?: string;
  chainId?: string;
  /**
   * When true (default), a configured numeric chainId such as `evm:31337`
   * is passed to ethers as a static network to avoid steady `eth_chainId`
   * detection calls. Set to false only when a test or caller intentionally
   * wants dynamic provider network detection.
   */
  staticNetwork?: boolean;
  /** Overall submitted-transaction receipt deadline. Defaults to 10 minutes. */
  receiptTimeoutMs?: number;
  /**
   * Operator-selected canonical block confirmations required before a mined
   * publish receipt may become terminal. The receipt block itself counts as
   * confirmation 1. Lower values reduce wallet wait time but increase the risk
   * that a chain reorganization reverses an already accepted receipt. A value
   * of 1 gives no successor-block buffer. Defaults to 1.
   */
  finalityConfirmations?: number;
  /**
   * `chain.boundedAuthorityReads` — allow the node's own event index to answer
   * Context Graph authority reads whose caller asked for bounded freshness.
   *
   * Defaults to `false`. Turning it on lets those reads be served locally when
   * the index can prove coverage, lineage and freshness at its anchor, which
   * removes the repeated `getContextGraph` call behind query, sync and
   * reconciliation. It never applies to a read that asked to be live — key
   * issuance, plaintext downgrade and roster mutation are unaffected — and a
   * read the index declines falls through to the chain.
   *
   * It exists as a switch so that a suspect index can be taken out of the
   * answer without a deploy. That covers these reads only: the agent's
   * read-only host and sync checks, and its reconcile passes, ask the index
   * themselves (`finalized-index-or-live`) and may be allowed by it either way.
   */
  boundedAuthorityReads?: boolean;
  /**
   * `chain.indexTickMs` (T): how long one completed finalized Context Graph
   * authority projection answers reads before the next read refreshes it, in
   * milliseconds. After a FAILED refresh the previous projection keeps
   * answering until it is `min(max(3T, 15s), 5m)` old, then reads fail closed.
   * A positive integer; defaults to 6000. Values above five minutes do not
   * extend cache service past the RFC-64 accepted-authority interval. Affects
   * only the durable authority index, so it is inert without
   * `localContextGraphAuthorityIndexStore`.
   */
  indexTickMs?: number;
  /**
   * Optional operator cap for transaction fee-per-gas fields (wei). Applied to
   * EIP-1559 maxFee/maxPriorityFee and legacy gasPrice after ethers populates a
   * transaction. Omit for provider-selected fees.
   */
  maxFeePerGasWei?: bigint;
  /**
   * TTL (ms) for re-resolving `RandomSampling` / `RandomSamplingStorage`
   * addresses from the Hub. Defaults to 5 minutes. Values `<= 0` are
   * treated as "use default" and intentionally NOT supported as a
   * "disable periodic refresh" mode: even with the Hub rotation poller
   * and the `Only Contracts in Hub` retry wrapper, a missed event on
   * a read-only path (e.g. `getActiveProofPeriodStatus`,
   * `getNodeChallenge`) would leave the adapter pinned to a stale
   * address until restart, exactly the failure mode this cache exists
   * to prevent. The TTL is a backstop, not the primary refresh
   * mechanism — keep it short enough that a missed rotation
   * self-heals within minutes and the steady-state RPC overhead is
   * still effectively zero.
   */
  randomSamplingHubRefreshMs?: number;
  /**
   * Policy that controls how the V10 publish / update auto-approve sizes
   * its TRAC allowance request. Defaults to {@link DEFAULT_APPROVAL_POLICY}
   * (`per-publish`), preserving the bounded-per-publish behaviour that
   * existed before this field landed. See {@link ApprovalPolicy} for the
   * mode semantics.
   */
  approvalPolicy?: ApprovalPolicy;
  /**
   * Adapter/SDK-level tuning for the pre-10.0.4 `getMaxKaNumberForAuthor`
   * `KnowledgeAssetCreated` fallback scan: the `eth_getLogs` block-window, in
   * blocks. Default 2,000 — the smallest common provider range cap (e.g. Base
   * Sepolia). Raise it (when constructing the adapter directly) on an RPC that
   * serves larger ranges so the bounded fallback covers an older pre-10.0.4
   * deployment in fewer calls. NOTE: this is an adapter-level option — the
   * daemon/agent node config does not currently forward it. A finite value `>= 1`
   * is floored to an integer (e.g. `10000.5` → `10000`); a non-finite or `< 1`
   * value falls back to the default. Irrelevant for >= 10.0.4 deployments (the
   * O(1) view is used).
   */
  kaHighWaterScanPageSize?: number;
  /**
   * Adapter/SDK-level tuning for the ContextGraphNameRegistry discovery scan:
   * the `eth_getLogs` block-window, in blocks. Default 2,000, matching the
   * smallest common provider cap. A finite value `>= 1` is floored; a
   * non-finite or `< 1` value falls back to the default.
   */
  cgRegistryScanPageSize?: number;
  /**
   * Optional durable cursor for daemon ContextGraphNameRegistry discovery scans.
   * The adapter still keeps an in-memory mirror; this store lets process
   * restarts resume from the last successfully covered prefix instead of
   * repeating a historical `eth_getLogs` walk.
   */
  contextGraphRegistryScanCursorStore?: ContextGraphRegistryScanCursorStore;
  /**
   * Optional file for the grants the marketplace found in the chain's logs, and how far it read them. With it,
   * `listBuyerAccounts` and `grantDigest` go on from there after a restart instead of from the contract's first block.
   * Not used on a local test chain.
   */
  buyerGrantsFile?: EventScanFile;
  /**
   * Optional durable finalized authority-history checkpoints. This explicitly
   * named composition input must point to process-owned local storage; the
   * structural interface itself does not pretend to enforce locality.
   */
  localContextGraphAuthorityHistoryStore?: ContextGraphAuthorityHistoryStore;
  /**
   * Optional process-owned durable contract-wide authority index. When present,
   * authority snapshots use one shared resumable contract scan instead of one
   * historical scan per Context Graph. Direct SDK consumers can omit it and
   * retain the legacy per-graph reader.
   */
  localContextGraphAuthorityIndexStore?: ContextGraphAuthorityIndexStore;
  /** Trusted core seed plus a bounded local tail; requires a local index store. */
  contextGraphAuthorityIndexBootstrap?: ContextGraphAuthorityIndexBootstrap;
  /**
   * Durable backing for the node's ONE chain log. Supplying it is what makes
   * an adapter OWN the tick: it builds the index runtime, starts the single
   * background pass, and binds itself to the result.
   *
   * There must be exactly one such adapter per process — the daemon gives the
   * store only to the agent's adapter (`lifecycle.ts`), never to the per-wallet
   * publisher adapters (`publisher-runner.ts:createPublisherWalletChain`) —
   * because a second one would be the second scanner this log exists to
   * delete. An adapter without it keeps every pre-log path exactly as it was.
   */
  chainEventLogStore?: ChainEventLogStore;
  /**
   * Late-bound read-only access to the ONE log owned by another adapter in
   * this process. Intended for publisher-wallet adapters: they borrow the
   * owning adapter's current generation without receiving its store/runtime.
   *
   * This source is authoritative over `attachChainEventLog`, including while
   * it returns `undefined` during cold start, rotation/rebuild, or shutdown.
   * A source and `chainEventLogStore` are mutually exclusive.
   */
  chainEventLogBindingSource?: ChainEventLogBindingSource;
  /**
   * Funding-aware publish wallet selection: minimum NATIVE gas balance (wei) an
   * operational wallet must hold to be PREFERRED when selecting the publish
   * signer. Default `0n` (strictly-positive: a wallet at exactly zero gas is
   * skipped in favour of a funded one). Selection only *prefers* a fundable
   * wallet — when none qualifies it still falls back to the best-funded
   * authorized wallet, so a too-low value is harmless. Raise it to reserve a
   * larger gas buffer.
   */
  minPublisherNativeWei?: bigint;
  /**
   * Funding-aware publish wallet selection: minimum TRAC balance (wei) an
   * operational wallet must hold to be PREFERRED when selecting the publish
   * signer. Default `0n` (strictly-positive), matching the on-chain
   * `V10_PUBLISH_ONCHAIN_MIN_ALLOWANCE`. See `minPublisherNativeWei`.
   */
  minPublisherTracWei?: bigint;
}

/** Every adapter option except where its operational wallets come from. */
export interface EVMAdapterOptions extends EVMAdapterBaseConfig {
  /** Admin wallet key used for profile/key-management transactions. */
  adminPrivateKey?: string;
  /**
   * Documents that this adapter is intentionally running without admin
   * authority. Missing admin keys are still accepted for backwards-compatible
   * publish/read-only usage; admin-only operations fail when invoked.
   */
  allowNoAdminSigner?: boolean;
}

/**
 * EVM adapter configuration: the options plus exactly one source of
 * operational wallets, local keys (`privateKey`, optionally `additionalKeys`)
 * or external `signers`.
 */
export type EVMAdapterConfig = EVMAdapterOptions & OperationalSignerSource;

export interface ContractCache {
  hub: Contract;
  identity?: Contract;
  profile?: Contract;
  /**
   * RFC 04 v0.3 — read getRelayCapable and listen for RelayCapabilityUpdated
   * events from here. Profile.sol is the only writer (via onlyContracts) but
   * the storage contract owns both the view surface and the event surface.
   */
  profileStorage?: Contract;
  knowledgeAssets?: Contract;
  knowledgeAssetsStorage?: Contract;
  knowledgeAssetStorage?: Contract;
  staking?: Contract;
  contextGraphNameRegistry?: Contract;
  token?: Contract;
  parametersStorage?: Contract;
  askStorage?: Contract;
  contextGraphs?: Contract;
  contextGraphStorage?: Contract;
  knowledgeAssetsLifecycle?: Contract;
  /** V10 NFT-backed PCA. Backs the PCA write surface + the publisher's
   *  `kcEpochs == lockDurationEpochs` discount check (SDK pre-coerces). */
  dkgPublishingConvictionNFT?: Contract;
  randomSampling?: Contract;
  randomSamplingStorage?: Contract;
  identityStorage?: Contract;
  convictionStakingStorage?: Contract;
  stakingStorage?: Contract;
  /**
   * Epoch oracle used by the update path to compute `remainingEpochs`
   * (`endEpoch - currentEpoch`) when sizing `newTokenAmount` so the
   * daemon's pre-flight matches `KnowledgeAssetsLifecycle._validateTokenAmount`.
   * Without this, byteSize-growth updates revert with `InvalidTokenAmount(1, 0)`
   * because the carry-forward `currentTokenAmount` produces `deltaTokenAmount == 0`.
   * Tracked at issue #831.
   */
  chronos?: Contract;
}

export function formatProviderContext(config: Pick<EVMAdapterConfig, 'chainId' | 'rpcUrl'>): string {
  let rpcHost: string;
  try {
    const parsed = new URL(config.rpcUrl);
    rpcHost = parsed.host || parsed.protocol || 'unknown-rpc';
  } catch {
    rpcHost = 'unparseable-rpc';
  }
  return `chainId=${config.chainId ?? 'unknown'} rpc=${rpcHost}`;
}
