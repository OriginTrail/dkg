// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 author gate, chain side (ContextGraphs 10.1.0).
 *
 * A curated context graph binds a Knowledge Asset only when the KA's
 * EIP-712-attested author (`kaId >> 96`) is on the graph's publisher list. The
 * graph's owner, its curator, its roster members and any PCA count only when
 * they are on that list. `ContextGraphs.isAuthorizedAuthor(cgId, author)` is
 * the view; `ContextGraphs.registerKnowledgeAsset` enforces it, so an unlisted
 * author makes `KnowledgeAssetsLifecycle.publish` revert
 * `AuthorNotContextGraphPublisher(cgId, author)`.
 *
 * Who SENDS (and pays for) the publish is the separate sender gate
 * (`isAuthorizedPublisher`), which 10.1.0 opens to any non-zero wallet.
 * Facades before 10.1.0 have neither the view nor the rule.
 */
import { ethers } from 'ethers';
import { RpcEndpointsExhaustedError } from './chain-rpc-transport-error.js';
import { enrichEvmError, errorCode, errorMessage } from './evm-adapter-errors.js';

/** The custom error ContextGraphs >= 10.1.0 reverts with when the author is not on the graph's publisher list. */
export const AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER_ERROR = 'AuthorNotContextGraphPublisher' as const;

/**
 * An adapter that can ask the author gate. Optional chain capability, kept out
 * of `ChainAdapter` itself: an adapter without it, like a facade before 10.1.0,
 * has no gate to ask, and the chain stays authoritative.
 */
export interface ContextGraphAuthorGate {
  /**
   * Whether a Knowledge Asset whose EIP-712-attested author is `author` may be
   * published into `contextGraphId` (`ContextGraphs.isAuthorizedAuthor`). A
   * curated graph admits only authors on its publisher list; an open graph
   * admits any author; unknown or deactivated ids admit none. Resolves
   * `undefined` when the deployed ContextGraphs predates the gate (< 10.1.0).
   * Rejects on transport failures.
   */
  isAuthorizedAuthor(contextGraphId: bigint, author: string): Promise<boolean | undefined>;
}

/** Whether `chain` exposes the author gate. */
export function hasContextGraphAuthorGate(chain: unknown): chain is ContextGraphAuthorGate {
  return typeof (chain as Partial<ContextGraphAuthorGate> | null | undefined)?.isAuthorizedAuthor === 'function';
}

/**
 * The reason ethers v6 gives a revert whose data the node returns as `0x`
 * (message "execution reverted (no data present; likely require(false)
 * occurred"). A Solidity `require(false, "require(false)")` carries its reason
 * in the revert data, so with data `0x` this reason is always ethers' own.
 */
const EMPTY_REVERT_REASON = 'require(false)';

/**
 * True for the shapes a call takes when the deployed contract has no such
 * view: a revert without any revert data (no matching selector and no
 * fallback), an empty `0x` result that does not decode (a fallback that
 * returns nothing), or an explicit selector message from the node. ethers v6
 * reports the revert without data in one of
 * two ways, depending on whether the node echoes the empty data: `data` null
 * with "missing revert data" (geth), or `data` `0x` with the reason
 * `require(false)` (Hardhat and others). The OT-RFC-76 views never revert
 * without data by themselves (they check that a graph exists before reading
 * it, and the capability probe `isAuthorizedAuthor(0, address(0))` returns
 * before any call). A revert that carries data or a reason of its own is
 * never "absent". A revert without data, or an empty result, is not proof
 * either: see {@link isRevertWithoutData}, {@link isEmptyCallResult} and
 * {@link contextGraphsMethodAbsent}.
 */
export function isAbsentContractViewError(err: unknown): boolean {
  if (err instanceof Error) enrichEvmError(err);
  const message = errorMessage(err).toLowerCase();
  if (message.includes('function selector') || message.includes('selector not recognized')) return true;
  if (errorCode(err) === 'BAD_DATA') return isEmptyCallResult(err);
  return isRevertWithoutData(err);
}

/**
 * True for ethers' BAD_DATA on a call that returned no data (`0x`). Besides a
 * fallback that returns nothing, that is what a call to an address without
 * code returns, and so what an endpoint that has not seen a contract's
 * deployment answers. So on its own it does not show that a method is absent;
 * {@link contextGraphsMethodAbsent} checks the bytecode.
 */
export function isEmptyCallResult(err: unknown): boolean {
  if (err instanceof Error) enrichEvmError(err);
  if (errorCode(err) !== 'BAD_DATA') return false;
  const message = errorMessage(err).toLowerCase();
  return message.includes('could not decode result data') && message.includes('value="0x"');
}

/**
 * True for the CALL_EXCEPTION shapes of a revert without data (see
 * {@link isAbsentContractViewError}). ethers v6 builds the same shape from any
 * JSON-RPC error body on `eth_call` or `eth_estimateGas` (an HTTP-200
 * rate-limit body, "header not found"), so on its own it does not show that a
 * method is absent; {@link contextGraphsMethodAbsent} checks the bytecode.
 */
export function isRevertWithoutData(err: unknown): boolean {
  if (err instanceof Error) enrichEvmError(err);
  if (errorCode(err) !== 'CALL_EXCEPTION') return false;
  const { data, reason } = err as { data?: unknown; reason?: unknown };
  if (data != null && data !== '0x') return false;
  if (typeof reason !== 'string' || reason.length === 0) {
    return errorMessage(err).toLowerCase().includes('missing revert data');
  }
  return data === '0x' && reason === EMPTY_REVERT_REASON;
}

/** Whether an ethers call exception came from `eth_call` or `eth_estimateGas`, so no transaction was sent. */
export function isPreSendCallFailure(err: unknown): boolean {
  const action = (err as { action?: unknown } | null | undefined)?.action;
  return action === 'call' || action === 'estimateGas';
}

/** The ContextGraphs >= 10.1.0 methods a node calls, by name, with their signatures. */
export const CONTEXT_GRAPHS_PUBLISHER_LIST_METHODS = {
  isAuthorizedAuthor: 'isAuthorizedAuthor(uint256,address)',
  getPublishers: 'getPublishers(uint256)',
  addPublishers: 'addPublishers(uint256,address[])',
  removePublishers: 'removePublishers(uint256,address[])',
  createContextGraphWithPublishers:
    'createContextGraphWithPublishers((address[],address[],uint256,uint8,uint8,uint256,bytes32))',
} as const;

export type ContextGraphsPublisherListMethod = keyof typeof CONTEXT_GRAPHS_PUBLISHER_LIST_METHODS;

/**
 * Whether deployed runtime bytecode has a dispatcher entry for `selector`. A
 * Solidity dispatcher compares the call's selector with `PUSH4 <selector>`
 * (opcode `0x63`), so the match is on `63<selector>`, not on 4 bytes that may
 * occur anywhere. None of the selectors above starts with a zero byte, so each
 * is pushed with PUSH4.
 */
export function codeHasDispatcherSelector(code: string, selector: string): boolean {
  return code.toLowerCase().includes(`63${selector.toLowerCase().replace(/^0x/, '')}`);
}

/** Per adapter: whether the ContextGraphs at an address has a method. Code at an address does not change. */
const contextGraphsMethodPresence = new WeakMap<object, Map<string, boolean>>();

async function contractHandleAddress(contract: unknown): Promise<string> {
  const handle = contract as { getAddress?: () => Promise<string>; target?: unknown };
  if (typeof handle.getAddress === 'function') return ethers.getAddress(await handle.getAddress());
  if (typeof handle.target === 'string' && ethers.isAddress(handle.target)) return ethers.getAddress(handle.target);
  throw new Error('The ContextGraphs address is unavailable from the resolved contract handle.');
}

/**
 * Whether `err`, thrown by calling `method` on the deployed ContextGraphs
 * `contract`, proves that the facade lacks the method (a facade before
 * 10.1.0). An explicit selector message is proof. A revert without data, or
 * an empty `0x` result, is proof only when the deployed bytecode has no
 * dispatcher entry for the method; when it has one, the call failed for
 * another reason (a JSON-RPC error, or an endpoint that has not seen the
 * deployment), and this answers `false`. ContextGraphs is resolved from the
 * Hub, not through a proxy, so its bytecode holds its own dispatcher.
 * `readCode` is `eth_getCode` with endpoint failover; its answer is kept per
 * `cacheOwner` and address. When it shows no code at the address, nothing is
 * known or kept, and this rejects retryably.
 */
export async function contextGraphsMethodAbsent(
  cacheOwner: object,
  contract: unknown,
  method: ContextGraphsPublisherListMethod,
  err: unknown,
  readCode: (address: string) => Promise<string>,
): Promise<boolean> {
  if (!isAbsentContractViewError(err)) return false;
  if (!isRevertWithoutData(err) && !isEmptyCallResult(err)) return true;
  const address = await contractHandleAddress(contract);
  const selector = ethers.id(CONTEXT_GRAPHS_PUBLISHER_LIST_METHODS[method]).slice(0, 10);
  const key = `${address}:${selector}`;
  const cached = contextGraphsMethodPresence.get(cacheOwner)?.get(key);
  if (cached !== undefined) return !cached;
  const code = await readCode(address);
  if (!code || code === '0x') {
    // An endpoint behind the deployment, or a wrong address: either way not proof of an older facade.
    throw new RpcEndpointsExhaustedError(
      `ContextGraphs resolved to ${address}, but the chain RPC shows no contract code there, ` +
        'so whether it keeps publisher lists is unknown. Try again.',
    );
  }
  const present = codeHasDispatcherSelector(code, selector);
  let known = contextGraphsMethodPresence.get(cacheOwner);
  if (!known) {
    known = new Map<string, boolean>();
    contextGraphsMethodPresence.set(cacheOwner, known);
  }
  known.set(key, present);
  return !present;
}

/**
 * The retryable error for a call to `method` that failed without revert data,
 * or returned no data, on a ContextGraphs that has the method: the chain could
 * not be read, so the call says nothing about the facade or the answer.
 * Carries the transport code the daemon answers with a retryable 503.
 */
export function contextGraphsCallFailedError(
  method: ContextGraphsPublisherListMethod,
  cause: unknown,
): RpcEndpointsExhaustedError {
  return new RpcEndpointsExhaustedError(
    `ContextGraphs.${method} failed without revert data or returned no data, and the deployed ContextGraphs has that method, ` +
      'so the chain RPC failed the call. Try again.',
    { cause },
  );
}
