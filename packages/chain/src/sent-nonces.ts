// SPDX-License-Identifier: Apache-2.0

/**
 * The next nonce each wallet of this node should get, known from what the node sent.
 *
 * A write is signed at the wallet's pending transaction count. A public endpoint is often several
 * servers, and one of them may be a transaction or two behind: it then answers with a nonce this
 * node has used already, and the write signed at it is refused as "nonce too low", or competes
 * with the earlier transaction while that one is still unmined.
 *
 * So the number remembered here only tells that an answer is behind, and is never signed itself:
 * the count is asked for again until an endpoint has caught up. The nonce signed is always one an
 * endpoint gave, which is why an accepted broadcast is enough to remember. Should the transaction
 * be dropped, its block be removed or a local chain start over, no endpoint catches up; after
 * `RECOUNT_WINDOW_MS` the write then takes the endpoint's answer and leaves no gap below it.
 */

import { sleep } from './evm-adapter-rpc.js';
import type { PreparedTransaction } from './rpc-failover-client.js';

/** How long a write asks again before it goes on with the count the endpoints give. */
export const RECOUNT_WINDOW_MS = 10_000;

/** The pause before each new question; the last one repeats. The first question is asked at once. */
const RECOUNT_PAUSES_MS = [0, 250, 500, 1_000];

export class SentNonces {
  private readonly next = new Map<string, number>();

  /**
   * An endpoint accepted this wallet's transaction. Called in the wallet's lane, so the latest call
   * is right even when it is lower than the one before: the chain has then gone back.
   */
  accepted(address: string, nonce: number | undefined): void {
    if (nonce !== undefined) this.next.set(address, nonce + 1);
  }

  /**
   * `prepared`, at a nonce that is not behind this wallet's own transactions if an endpoint gives
   * one in time. `readPending` reads the pending count, preferring an endpoint that has reached
   * `atLeast`. Runs before signing, in the wallet's lane.
   */
  async catchUp(
    prepared: PreparedTransaction,
    label: string,
    readPending: (atLeast: number) => Promise<number>,
  ): Promise<PreparedTransaction> {
    const expected = this.next.get(prepared.signer.address);
    let nonce = prepared.transaction.nonce;
    if (expected === undefined || typeof nonce !== 'number' || nonce >= expected) return prepared;
    console.warn(
      `[chain] ${label}: the RPC endpoint gave nonce ${nonce}, but this node has sent this wallet's ` +
      `transactions up to ${expected - 1}; asking again`,
    );
    const deadline = Date.now() + RECOUNT_WINDOW_MS;
    for (let i = 0; nonce < expected; i += 1) {
      const pause = RECOUNT_PAUSES_MS[Math.min(i, RECOUNT_PAUSES_MS.length - 1)];
      if (Date.now() + pause > deadline) {
        console.warn(`[chain] ${label}: no RPC endpoint has caught up; going on with nonce ${nonce}`);
        break;
      }
      await sleep(pause);
      // A failed read says nothing about the wallet, so the last answer stands.
      nonce = await readPending(expected).catch(() => nonce as number);
    }
    return { ...prepared, transaction: { ...prepared.transaction, nonce } };
  }
}
