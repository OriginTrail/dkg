// SPDX-License-Identifier: Apache-2.0

import type { NodeChallenge } from './chain-adapter.js';
import { sleep } from './evm-adapter-rpc.js';

/**
 * How long an endpoint gets to catch up with the block of our own transaction.
 * No read starts later than this. A read that is running is not cut short, so
 * an endpoint that hangs adds its attempt timeout to the wait.
 */
const CATCH_UP_WINDOW_MS = 5_000;
const FIRST_WAIT_MS = 250;

/**
 * `createChallenge` was mined, but no RPC endpoint returned the new challenge in
 * time. Nothing is lost: the challenge is stored, and a later read finds it.
 */
export class RpcEndpointBehindError extends Error {
  readonly name = 'RpcEndpointBehindError';
}

/** What the `ChallengeGenerated` event says about the challenge a transaction created. */
export type CreatedChallengeId = Pick<
  NodeChallenge,
  'knowledgeAssetId' | 'chunkId' | 'epoch' | 'activeProofPeriodStartBlock'
>;

/**
 * Read back the challenge that a mined `createChallenge` stored.
 *
 * An RPC endpoint that has not seen the block yet returns the challenge before
 * it, or none. The contract compares a proof with the stored challenge, so an
 * answer to the old one looks like damaged data. `read` therefore passes
 * `isStale` to the failover loop, which asks the next endpoint at once. While
 * every answer is stale, the read is repeated with growing waits.
 *
 * Returns null if the endpoints are still behind when `CATCH_UP_WINDOW_MS` is
 * over. A read that fails without any stale answer rejects as it is.
 */
export async function readCreatedChallenge(
  created: CreatedChallengeId,
  read: (isStale: (raw: unknown) => boolean) => Promise<unknown>,
  decode: (raw: unknown) => NodeChallenge | null,
): Promise<NodeChallenge | null> {
  const giveUpAt = Date.now() + CATCH_UP_WINDOW_MS;
  for (let waitMs = FIRST_WAIT_MS; ; waitMs *= 2) {
    let sawStale = false;
    try {
      const challenge = decode(await read((raw) => {
        const stale = !isCreated(decode(raw), created);
        sawStale ||= stale;
        return stale;
      }));
      if (isCreated(challenge, created)) return challenge;
    } catch (err) {
      // One endpoint is behind and another failed: the first can still catch up.
      if (!sawStale) throw err;
    }
    if (Date.now() + waitMs > giveUpAt) return null;
    await sleep(waitMs);
  }
}

function isCreated(challenge: NodeChallenge | null, created: CreatedChallengeId): boolean {
  return challenge !== null
    && challenge.knowledgeAssetId === created.knowledgeAssetId
    && challenge.chunkId === created.chunkId
    && challenge.epoch === created.epoch
    && challenge.activeProofPeriodStartBlock === created.activeProofPeriodStartBlock;
}
