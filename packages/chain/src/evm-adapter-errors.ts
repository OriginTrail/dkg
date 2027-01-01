// SPDX-License-Identifier: Apache-2.0

/**
 * EVM error decoding / classification helpers extracted from
 * evm-adapter.ts. Covers low-level error-shape extraction
 * (`errorMessage` / `errorName` / `errorCode` / `errorStatus`), custom-error ABI
 * decoding (`decodeEvmError` / `enrichEvmError` and the lazily-cached
 * error/PCA interfaces), the Hub-stale revert markers, and the
 * `TooLowAllowance` classifier. Bodies are a 1:1 move from the original
 * module.
 */
import { ethers, ErrorFragment, Interface } from 'ethers';
import {
  PCA_FUNDING_UNKNOWN_CODE,
  PCA_FUNDING_UNKNOWN_MESSAGE,
  NO_FUNDED_PUBLISHER_WALLET_CODE,
  NO_FUNDED_PUBLISHER_WALLET_MESSAGE_PREFIX,
  messageIndicatesNoFundedPublisherWallet,
} from '@origintrail-official/dkg-core';
import { loadAbi, loadVendoredAbis } from './evm-adapter-abi.js';
import { isRemoteSignerError } from './remote-signer-errors.js';

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  try { return JSON.stringify(err); } catch { return String(err); }
}

/**
 * Read the top-level error class name exposed by Error / DOMException shapes.
 * Unlike status and code extraction, this deliberately does not traverse
 * wrappers: a name describes the caught surface error, while nested transport
 * metadata is decoded separately by {@link errorCode} / {@link errorStatus}.
 */
export function errorName(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const { name } = err as { name?: unknown };
  return typeof name === 'string' ? name : '';
}

export function errorCode(err: unknown): string {
  return String((err as any)?.code ?? (err as any)?.error?.code ?? '').toUpperCase();
}

/** One cycle/depth-bounded traversal for the wrapper graph shared by selectors. */
function* wrappedRpcErrorRecords(err: unknown): Generator<Record<string, unknown>> {
  const seen = new Set<unknown>();
  const pending: Array<{ value: unknown; depth: number }> = [{ value: err, depth: 0 }];
  while (pending.length > 0) {
    const { value, depth } = pending.pop()!;
    if (value == null || typeof value !== 'object' || depth > 6 || seen.has(value)) continue;
    seen.add(value);
    const record = value as Record<string, unknown>;
    yield record;
    // Reverse push preserves the established cause → info → error → response walk.
    for (const key of ['response', 'error', 'info', 'cause']) {
      pending.push({ value: record[key], depth: depth + 1 });
    }
  }
}

/**
 * True when `err`, or an error it wraps anywhere in the wrapper graph the
 * selectors here walk, is a failure of an external signer. Such a failure is
 * final: no contract-error recovery may read its text as a revert and ask the
 * signer for another signature.
 */
export function isCausedByRemoteSigner(err: unknown): boolean {
  for (const record of wrappedRpcErrorRecords(err)) {
    if (isRemoteSignerError(record)) return true;
  }
  return false;
}

export function errorStatus(err: unknown): number | undefined {
  // Walk the nested wrapper chains ethers v6 / managed RPCs actually populate, so
  // a provider HTTP status buried at e.g. `err.cause.info.error.status` is still
  // found (a shallow one-level read misses it and the caller would misclassify a
  // 401/403/429 as a non-status error). Depth- and cycle-bounded.
  for (const record of wrappedRpcErrorRecords(err)) {
    for (const raw of [
      record.status,
      record.statusCode,
    ]) {
      // Numeric, OR a digit-only string ("429"/"401") — several wrapped RPC/fetch
      // errors serialize the HTTP status as a string, so coerce those too rather
      // than missing them and falling back to message heuristics.
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
      if (typeof raw === 'string' && /^\d{3}$/.test(raw.trim())) return Number(raw);
    }
  }
  return undefined;
}

/**
 * Extract a standard HTTP `Retry-After` delay from the wrapper shapes used by
 * ethers, undici, and managed JSON-RPC providers. Both delta-seconds and HTTP
 * dates are accepted. The result is deliberately only metadata: callers own
 * their policy cap and must never sleep an unbounded provider-supplied value.
 */
export function errorRetryAfterMs(
  err: unknown,
  nowMs: number = Date.now(),
): number | undefined {
  const delays: number[] = [];

  const record = (raw: unknown): void => {
    if (typeof raw !== 'string' && typeof raw !== 'number') return;
    const value = String(raw).trim();
    if (value.length === 0) return;
    if (/^\d+$/u.test(value)) {
      const seconds = Number(value);
      if (Number.isSafeInteger(seconds) && seconds >= 0) {
        const delay = seconds * 1_000;
        if (Number.isSafeInteger(delay)) delays.push(delay);
      }
      return;
    }
    const dateMs = Date.parse(value);
    if (Number.isFinite(dateMs)) delays.push(Math.max(0, dateMs - nowMs));
  };

  const readHeaders = (headers: unknown): void => {
    if (headers == null || typeof headers !== 'object') return;
    const get = (headers as { get?: unknown }).get;
    if (typeof get === 'function') {
      try {
        record(get.call(headers, 'retry-after'));
      } catch {
        // A foreign Headers-like object must not break RPC error handling.
      }
    }
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === 'retry-after') record(value);
    }
  };

  for (const candidate of wrappedRpcErrorRecords(err)) {
    readHeaders(candidate.headers);
  }
  return delays.length === 0 ? undefined : Math.max(...delays);
}

/**
 * Substrings we treat as "the Hub no longer recognises this contract
 * as a registered participant" — i.e. the cached address is stale and
 * the next call should re-resolve from the Hub. Conservative match on
 * the canonical revert wording from `ContractStatus.onlyContracts` /
 * `UnauthorizedAccess(Only Contracts in Hub)` so we don't accidentally
 * drop the cache on an unrelated authorization failure.
 */
export const HUB_STALE_ERROR_MARKERS = [
  'Only Contracts in Hub',
  'UnauthorizedAccess(Only Contracts in Hub)',
];

/** A write reverted because a cached contract is no longer registered in the Hub; never a signer failure. */
export function isHubStaleError(err: unknown): boolean {
  if (isCausedByRemoteSigner(err)) return false;
  const message = err instanceof Error ? err.message : '';
  return HUB_STALE_ERROR_MARKERS.some((marker) => message.includes(marker));
}

let _errorInterface: Interface | null = null;
let _pcaLogicInterface: Interface | null = null;

/**
 * Lazy-cached `ethers.Interface` over the `PublishingConviction` (logic)
 * contract ABI.
 *
 * Post PR #650, all PCA state-change events (`AccountCreated`, `ToppedUp`,
 * `CostCovered`, `WindowSettled`, `AccountFinalSwept`,
 * `AgentRegistered`, `AgentDeregistered`) are emitted by the logic contract
 * — NOT by the `DKGPublishingConvictionNFT` wrapper. Receipt-log parsing
 * for those events MUST go through this interface; parsing through the
 * wrapper's interface returns `null` because the wrapper ABI no longer
 * declares those events. See `DKGPublishingConvictionNFT.sol` NatSpec
 * "Deliberate breaks in the v2.x → v3.0.0 wrapper bump".
 */
export function getPcaLogicInterface(): Interface {
  if (_pcaLogicInterface) return _pcaLogicInterface;
  _pcaLogicInterface = new Interface(loadAbi('PublishingConviction') as any[]);
  return _pcaLogicInterface;
}

/**
 * Lazy-cached `ethers.Interface` over the custom errors of every vendored
 * ABI (see `loadVendoredAbis`). An error from a base contract or library is
 * declared by every ABI that can revert with it, so fragments are deduped
 * by selector. The first declaration wins, which ranks the live top-level
 * ABIs ahead of `archive/`.
 */
export function getErrorInterface(): Interface {
  if (_errorInterface) return _errorInterface;
  const errors = new Map<string, ErrorFragment>();
  for (const abi of loadVendoredAbis()) {
    for (const entry of abi) {
      if (entry.type !== 'error') continue;
      const fragment = ErrorFragment.from(entry);
      if (!errors.has(fragment.selector)) errors.set(fragment.selector, fragment);
    }
  }
  _errorInterface = new Interface([...errors.values()]);
  return _errorInterface;
}

export type DecodedEvmError = {
  name: string;
  args: ethers.Result;
  signature?: string;
  selector?: string;
};

/**
 * Decode an EVM custom error selector into a human-readable string.
 * Returns null if the selector doesn't match any known contract error.
 */
export function decodeEvmError(data: string | Uint8Array): DecodedEvmError | null {
  try {
    const hex = typeof data === 'string' ? data : ethers.hexlify(data);
    if (hex.length < 10) return null;
    const parsed = getErrorInterface().parseError(hex);
    return parsed
      ? {
          name: parsed.name,
          args: parsed.args,
          signature: parsed.signature,
          selector: parsed.selector,
        }
      : null;
  } catch {
    return null;
  }
}

type EvmErrorLike = {
  data?: unknown;
  errorData?: unknown;
  message?: unknown;
  revert?: unknown;
  [key: string]: unknown;
};

type RawRevertData = string | Uint8Array;

const RAW_REVERT_DATA_WRAPPER_KEYS = [
  'error',
  'cause',
  'info',
  'data',
  'originalError',
] as const;

function isRawRevertData(raw: unknown): raw is RawRevertData {
  if (raw instanceof Uint8Array) return true;
  return typeof raw === 'string' && /^0x[0-9a-fA-F]+$/.test(raw);
}

function rawRevertDataFromDirectFields(err: EvmErrorLike): RawRevertData[] {
  const candidates: RawRevertData[] = [];
  for (const raw of [err.data, err.errorData]) {
    if (isRawRevertData(raw)) candidates.push(raw);
  }
  return candidates;
}

function rawRevertDataFromMessage(message: string): string | null {
  // Match the revert-data hex across the RPC-shape variants we see in the
  // wild. CH-10:
  //   - Hardhat:        ... data="0x..."             (key="value", quoted)
  //   - Geth:           ... data: "0x..."            (key: value, JS-object)
  //   - Geth no-quote:  ... data=0x...               (key=value, unquoted)
  //   - Infura/Alchemy: ... errorData="0x..."        (errorData= prefix)
  //   - JSON body:      ... "data":"0x..."           (JSON-encoded provider error)
  // Leading non-letter (or string start) ensures `errorData` doesn't match
  // as `data`. Separator class accepts any combination of `=`, `:`, `"`,
  // `'`, whitespace.
  const match = message.match(
    /(?:^|[^a-zA-Z])(?:errorData|data)["':=\s]+(0x[0-9a-fA-F]+)/,
  );
  return match?.[1] ?? null;
}

function rawRevertDataFromWrapperFields(err: EvmErrorLike): RawRevertData[] {
  const candidates: RawRevertData[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number) => {
    if (!value || typeof value !== 'object' || seen.has(value) || depth > 5) return;
    seen.add(value);
    const e = value as EvmErrorLike;
    candidates.push(...rawRevertDataFromDirectFields(e));
    if (typeof e.message === 'string') {
      const messageData = rawRevertDataFromMessage(e.message);
      if (messageData) candidates.push(messageData);
    }
    for (const key of RAW_REVERT_DATA_WRAPPER_KEYS) {
      visit(e[key], depth + 1);
    }
  };
  for (const key of RAW_REVERT_DATA_WRAPPER_KEYS) {
    visit(err[key], 1);
  }
  return candidates;
}

/**
 * Enrich a caught EVM error with a decoded custom error name.
 * Modifies the error message in-place and returns the decoded name (if any).
 */
export function enrichEvmError(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as EvmErrorLike;
  const message = typeof e.message === 'string' ? e.message : '';
  const messageData = rawRevertDataFromMessage(message);
  const candidates = [
    ...rawRevertDataFromDirectFields(e),
    ...rawRevertDataFromWrapperFields(e),
    ...(messageData ? [messageData] : []),
  ];
  let decoded: ReturnType<typeof decodeEvmError> = null;
  for (const data of candidates) {
    decoded = decodeEvmError(data);
    if (decoded) break;
  }
  if (!decoded) return null;
  const argsStr = decoded.args.length > 0 ? `(${decoded.args.join(', ')})` : '';
  const decodedStr = `${decoded.name}${argsStr}`;
  if (typeof e.message === 'string') {
    e.message = e.message.replace('unknown custom error', decodedStr);
  }
  e.revert = {
    name: decoded.name,
    signature: decoded.signature,
    selector: decoded.selector,
    args: decoded.args,
  };
  return decoded.name;
}

/**
 * #888 — true iff `err` is the V10 publish `TooLowAllowance(TRAC, ...)`
 * custom-error revert.
 *
 * The on-chain allowance read that gates the auto-approve and the
 * `estimateGas` that ethers runs while populating the publish tx can
 * observe a *stale* allowance on an internally load-balanced RPC: a
 * just-consumed per-publish `1`-wei floor still reads as `1` (so the
 * re-approve is skipped), or a freshly-sent approve has not yet
 * propagated to the read replica. Either way the contract reverts
 * `TooLowAllowance` during gas estimation — strictly BEFORE broadcast —
 * and the publisher can recover by forcing a fresh approve and retrying.
 *
 * Matches ethers v6's decoded custom-error shape (`err.revert.name`) and
 * falls back to string matching on the message / shortMessage / reason /
 * nested cause so a stringified or re-wrapped revert is still caught.
 */
export function isTooLowAllowanceError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  // A signer's refusal is never a revert, whatever its text says.
  if (isCausedByRemoteSigner(err)) return false;
  const e = err as {
    revert?: { name?: unknown };
    message?: unknown;
    shortMessage?: unknown;
    reason?: unknown;
    cause?: unknown;
  };
  if (typeof e.revert?.name === 'string' && e.revert.name === 'TooLowAllowance') {
    return true;
  }
  const causeMessage =
    e.cause && typeof e.cause === 'object'
      ? (e.cause as { message?: unknown }).message
      : undefined;
  const haystack = [e.message, e.shortMessage, e.reason, causeMessage]
    .filter((s): s is string => typeof s === 'string')
    .join(' ');
  return /TooLowAllowance/i.test(haystack);
}

/**
 * True iff `err` is an ethers/RPC NATIVE-gas insufficient-funds error
 * (`code: 'INSUFFICIENT_FUNDS'` or an `insufficient funds for gas * price + value`
 * message). A TRAC-balance shortfall is NOT this — it surfaces as a generic
 * contract revert (`transferFrom`), so callers confirm a TRAC shortfall with a
 * balance read rather than this classifier.
 */
export function isInsufficientFundsError(err: unknown): boolean {
  if (errorCode(err) === 'INSUFFICIENT_FUNDS') return true;
  return /insufficient funds/i.test(errorMessage(err));
}

/**
 * The gas an endpoint says an estimate had to fit into: `gas required exceeds allowance (N)`, by some
 * endpoints without the parentheses, or `out of gas: gas required exceeds: N`. ethers reports that
 * answer as a revert without data and keeps the endpoint's text inside.
 * `undefined` when no error in the chain says it.
 */
export function statedGasAllowance(err: unknown): bigint | undefined {
  for (const { message } of wrappedRpcErrorRecords(err)) {
    const stated = typeof message === 'string' ? /gas required exceeds(?: allowance)?:? \(?(\d+)/i.exec(message) : null;
    if (stated) return BigInt(stated[1]!);
  }
  return undefined;
}

/** Machine-readable code carried by {@link InsufficientPublisherFundsError}.
 *  Defined in dkg-core (UI-safe shared package) and re-exported here so chain
 *  consumers can keep importing it from dkg-chain. */
export { NO_FUNDED_PUBLISHER_WALLET_CODE };

/** Per-operational-wallet balance snapshot for the no-funded-wallet diagnostic. */
export interface PublisherWalletBalance {
  address: string;
  /** Native gas balance (wei), or `null` when it could not be read. */
  nativeWei: bigint | null;
  /** TRAC balance (wei), or `null` when it could not be read / no token contract. */
  tracWei: bigint | null;
}

/**
 * Thrown when a publish cannot proceed because no operational wallet holds the
 * funds (native gas AND TRAC) a publish requires. Carries a stable `code` and
 * the per-wallet balances so the daemon route / node-ui can surface an
 * actionable "fund a wallet and retry" message instead of the raw ethers
 * "insufficient funds" string the user sees today.
 */
export class InsufficientPublisherFundsError extends Error {
  readonly code = NO_FUNDED_PUBLISHER_WALLET_CODE;
  readonly balances: PublisherWalletBalance[];
  /** A wallet that may pay has the TRAC, or needs none: gas is all it lacks. */
  readonly onlyGasMissing: boolean;
  constructor(message: string, balances: PublisherWalletBalance[], options?: { cause?: unknown; onlyGasMissing?: boolean }) {
    super(message, options);
    this.name = 'InsufficientPublisherFundsError';
    this.balances = balances;
    this.onlyGasMissing = options?.onlyGasMissing === true;
  }
}

/** A strict publish cannot prove PCA coverage while its chain reads are unavailable. */
export class PcaFundingUnknownError extends Error {
  readonly code = PCA_FUNDING_UNKNOWN_CODE;
  readonly readCode?: string;
  constructor(readCode?: string) {
    super(PCA_FUNDING_UNKNOWN_MESSAGE);
    this.name = 'PcaFundingUnknownError';
    this.readCode = readCode;
  }
}

/**
 * True iff `err` is the no-funded-publisher-wallet failure — code-first, with a
 * message-marker fallback for a wrapper that dropped `.code`. Uses the same
 * shared dkg-core contract (`messageIndicatesNoFundedPublisherWallet`) as the
 * daemon-side predicate, so the chain and daemon classifiers agree on semantics.
 */
export function isNoFundedPublisherWalletError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null | undefined;
  return e?.code === NO_FUNDED_PUBLISHER_WALLET_CODE
    || messageIndicatesNoFundedPublisherWallet(e?.message);
}

function formatWeiOrUnknown(wei: bigint | null): string {
  return wei === null ? 'unknown' : ethers.formatEther(wei);
}

/** What a refused publish can cost in gas; `approvalOnly`: that is the approval's part, the publish itself wasn't priced yet. */
export interface PublishGasNeed {
  readonly costWei: bigint;
  readonly approvalOnly: boolean;
}

/** Build the actionable, user-facing no-funded-wallet publish error message. */
export function formatNoFundedPublisherWalletMessage(balances: PublisherWalletBalance[], gasNeed?: PublishGasNeed): string {
  const lines = balances
    .map((b) => `  ${b.address}: ${formatWeiOrUnknown(b.tracWei)} TRAC, ${formatWeiOrUnknown(b.nativeWei)} gas`)
    .join('\n');
  return (
    `${NO_FUNDED_PUBLISHER_WALLET_MESSAGE_PREFIX} to publish to Verifiable Memory — ` +
    'each publish needs native gas AND TRAC on the same wallet. ' +
    (gasNeed === undefined ? '' : gasNeed.approvalOnly
      ? `This one needs up to ${ethers.formatEther(gasNeed.costWei)} gas for the TRAC approval alone, and the publish itself comes on top. `
      : `This one needs up to ${ethers.formatEther(gasNeed.costWei)} gas. `) +
    'Operational wallet balances:\n' + lines + '\n' +
    'Check chain.minPublisherNativeWei and chain.minPublisherTracWei. ' +
    'Fund one of these wallets (run `dkg wallets` to list addresses) and retry the publish.'
  );
}
