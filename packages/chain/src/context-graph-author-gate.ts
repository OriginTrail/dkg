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
 * True for the shapes a call takes when the deployed contract has no such
 * view (no matching selector and no fallback): a revert without any revert
 * data, an empty `0x` result that does not decode, or an explicit selector
 * message from the node. The OT-RFC-76 views never revert without data by
 * themselves (they check that a graph exists before reading it), so on a
 * facade that has the view none of these shapes can come from the view; they
 * mean it is absent. A revert that carries data or a reason is never "absent".
 */
export function isAbsentContractViewError(err: unknown): boolean {
  if (err instanceof Error) enrichEvmError(err);
  const code = errorCode(err);
  const message = errorMessage(err).toLowerCase();
  if (message.includes('function selector') || message.includes('selector not recognized')) return true;
  if (code === 'BAD_DATA') {
    return message.includes('could not decode result data') && message.includes('value="0x"');
  }
  if (code !== 'CALL_EXCEPTION') return false;
  const shape = err as { data?: unknown; reason?: unknown };
  const carriesRevert =
    (shape.data != null && shape.data !== '0x') ||
    (typeof shape.reason === 'string' && shape.reason.length > 0);
  return !carriesRevert && message.includes('missing revert data');
}
