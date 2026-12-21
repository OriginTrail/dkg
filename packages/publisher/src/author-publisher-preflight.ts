// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76: a curated context graph accepts a Knowledge Asset only from an
 * author on its publisher list (ContextGraphs 10.1.0).
 *
 * The graph's owner, its curator, its roster members and the wallets of any
 * PCA count only when they are on that list. On chain the rule makes the
 * publish revert `AuthorNotContextGraphPublisher` after the ACKs were
 * collected; asking the gate first refuses the publish before any core is
 * asked to store or sign anything.
 *
 * The check is best effort. The chain stays authoritative, so the publish goes
 * ahead whenever the gate cannot answer: an adapter without it, a facade
 * before 10.1.0, a read that fails, or a context graph that is not on chain.
 * A "no" is asked again before it refuses: an endpoint behind the chain says
 * no for a graph, a list change or a transfer it has not seen yet, such as a
 * publish right after its graph was registered or its author was added.
 */
import { hasContextGraphAuthorGate } from '@origintrail-official/dkg-chain';
import { ethers } from 'ethers';

/** Code of {@link AuthorNotContextGraphPublisherError}. */
export const AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER_CODE = 'AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER' as const;

/** The waits before each new question after the gate said no: about three Base blocks in all. */
export const AUTHOR_GATE_RECHECK_DELAYS_MS: readonly number[] = Object.freeze([2_000, 4_000]);

/** How the gate's "no" is asked again; see {@link AUTHOR_GATE_RECHECK_DELAYS_MS}. */
export interface AuthorGateRecheckOptions {
  readonly recheckDelaysMs?: readonly number[];
  readonly sleep?: (ms: number) => Promise<void>;
}

/** The context graph would refuse this author on chain. Deterministic until the graph's publisher list changes. */
export class AuthorNotContextGraphPublisherError extends Error {
  readonly code = AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER_CODE;

  constructor(
    readonly contextGraphId: bigint,
    readonly authorAddress: string,
  ) {
    super(
      `Author ${authorAddress} is not on the publisher list of context graph ${contextGraphId}. A curated ` +
        'context graph accepts Knowledge Assets only from authors on its publisher list; being its owner, its ' +
        "curator, on its roster, or a wallet of a PCA does not count. The graph's owner can add the author " +
        'to the publisher list.',
    );
    this.name = 'AuthorNotContextGraphPublisherError';
  }
}

/**
 * Throw {@link AuthorNotContextGraphPublisherError} when the context graph's
 * author gate says no to `authorAddress` on every question; otherwise
 * resolve. `contextGraphId` is the on-chain id (a numeric string or bigint);
 * anything else is a local publish and is not checked.
 */
export async function assertAuthorIsContextGraphPublisher(
  chain: unknown,
  contextGraphId: string | bigint,
  authorAddress: string | undefined,
  options: AuthorGateRecheckOptions = {},
): Promise<void> {
  if (!authorAddress || !ethers.isAddress(authorAddress) || !hasContextGraphAuthorGate(chain)) return;
  let id: bigint;
  try {
    id = BigInt(contextGraphId);
  } catch {
    return;
  }
  if (id <= 0n) return;
  const delays = options.recheckDelaysMs ?? AUTHOR_GATE_RECHECK_DELAYS_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let asked = 0; ; asked += 1) {
    let allowed: boolean | undefined;
    try {
      allowed = await chain.isAuthorizedAuthor(id, authorAddress);
    } catch {
      return;
    }
    if (allowed !== false) return;
    if (asked >= delays.length) break;
    await sleep(delays[asked]);
  }
  throw new AuthorNotContextGraphPublisherError(id, ethers.getAddress(authorAddress));
}
