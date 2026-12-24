// SPDX-License-Identifier: Apache-2.0

import type { NodeChallenge } from '@origintrail-official/dkg-chain';
import { uint8ArrayEquals } from './local-challenge-material.js';
import { SOLVED_PERIOD_MAX_SKIP_MS } from './solved-period-skip.js';

/**
 * Recognises the challenge this node solved last when a tick reads it as still
 * unsolved, from an RPC endpoint that is behind the chain.
 *
 * `SolvedPeriodSkip` cannot do this: it drops its record when the period ends,
 * and then the old challenge can still come back. The WAL cannot either: a
 * write may be missing, and its entries do not name the chain. One instance
 * belongs to one prover, so to one identity on one chain, and is empty after a
 * restart.
 */
export class AnsweredChallenge {
  readonly #now: () => number;
  #last?: { readonly challenge: NodeChallenge; answeredUntilMs: number };

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  /**
   * Call only once `submitProof` has resolved. A proof that reverted, or whose
   * receipt was lost, must stay open for another attempt.
   *
   * A reorg can still drop the proof, or the contract owner clear the
   * challenge. So the answer counts for as long as `SolvedPeriodSkip` trusts a
   * solved challenge, and then an unsolved one is answered again.
   */
  remember(challenge: NodeChallenge): void {
    this.#last = { challenge, answeredUntilMs: this.#now() + SOLVED_PERIOD_MAX_SKIP_MS };
  }

  /** The node is asking for a new challenge, so the remembered one cannot open again. */
  supersede(): void {
    if (this.#last) this.#last.answeredUntilMs = Infinity;
  }

  matches(challenge: NodeChallenge): boolean {
    return this.#last !== undefined
      && this.#now() < this.#last.answeredUntilMs
      && isSameChallenge(this.#last.challenge, challenge);
  }
}

/**
 * The period alone does not identify a challenge: after the contract owner has
 * cleared one, the node draws another in the same period.
 */
function isSameChallenge(a: NodeChallenge, b: NodeChallenge): boolean {
  return a.epoch === b.epoch
    && a.activeProofPeriodStartBlock === b.activeProofPeriodStartBlock
    && a.knowledgeAssetStorageContract === b.knowledgeAssetStorageContract
    && a.knowledgeAssetId === b.knowledgeAssetId
    && a.chunkId === b.chunkId
    && uint8ArrayEquals(a.challengeRoot, b.challengeRoot);
}
