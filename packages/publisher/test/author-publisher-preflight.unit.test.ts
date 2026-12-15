// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 (ContextGraphs 10.1.0): the publisher asks the author gate before it collects
 * ACKs, asks a "no" again after a short wait, refuses an unlisted author with a typed
 * error, and otherwise leaves the decision to the chain.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  AUTHOR_GATE_RECHECK_DELAYS_MS,
  AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER_CODE,
  AuthorNotContextGraphPublisherError,
  assertAuthorIsContextGraphPublisher,
} from '../src/author-publisher-preflight.js';

const AUTHOR = '0x8ba1f109551bd432803012645ac136ddd64dba72';

/** The gate's answers in order; the last one repeats. */
function gate(...answers: Array<boolean | undefined | Error>) {
  const calls: Array<[bigint, string]> = [];
  return {
    calls,
    async isAuthorizedAuthor(contextGraphId: bigint, author: string): Promise<boolean | undefined> {
      calls.push([contextGraphId, author]);
      const answer = answers[Math.min(calls.length, answers.length) - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

describe('assertAuthorIsContextGraphPublisher', () => {
  it('refuses an author the graph does not list, after asking again, with a typed, checksummed error', async () => {
    const chain = gate(false);
    const sleep = vi.fn(async () => undefined);
    const refusal = await assertAuthorIsContextGraphPublisher(chain, '42', AUTHOR, { sleep }).catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(AuthorNotContextGraphPublisherError);
    const error = refusal as AuthorNotContextGraphPublisherError;
    expect(error.code).toBe(AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER_CODE);
    expect(error.contextGraphId).toBe(42n);
    expect(error.authorAddress).toBe(ethers.getAddress(AUTHOR));
    expect(error.message).toContain('not on the publisher list of context graph 42');
    expect(chain.calls).toEqual([[42n, AUTHOR], [42n, AUTHOR], [42n, AUTHOR]]);
    expect(sleep.mock.calls).toEqual(AUTHOR_GATE_RECHECK_DELAYS_MS.map((ms) => [ms]));
    expect(AUTHOR_GATE_RECHECK_DELAYS_MS.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(10_000);
  });

  it('lets an author through once an endpoint behind the chain has caught up', async () => {
    // A publish right after the author was added, or right after the graph was registered.
    const chain = gate(false, true);
    const sleep = vi.fn(async () => undefined);
    await expect(assertAuthorIsContextGraphPublisher(chain, 42n, AUTHOR, { sleep })).resolves.toBeUndefined();
    expect(chain.calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    // A read that fails while asking again proves nothing either.
    await expect(assertAuthorIsContextGraphPublisher(gate(false, new Error('RPC timeout')), 42n, AUTHOR, { sleep }))
      .resolves.toBeUndefined();
    // The waits are the caller's to set; none means one question.
    const once = gate(false);
    await expect(assertAuthorIsContextGraphPublisher(once, 42n, AUTHOR, { recheckDelaysMs: [] })).rejects.toThrow(AuthorNotContextGraphPublisherError);
    expect(once.calls).toHaveLength(1);
  });

  it('lets a listed author through', async () => {
    await expect(assertAuthorIsContextGraphPublisher(gate(true), 42n, AUTHOR)).resolves.toBeUndefined();
  });

  it('leaves the decision to the chain when the gate cannot answer', async () => {
    // A facade before 10.1.0 has no gate; a failed read proves nothing.
    await expect(assertAuthorIsContextGraphPublisher(gate(undefined), '42', AUTHOR)).resolves.toBeUndefined();
    await expect(assertAuthorIsContextGraphPublisher(gate(new Error('RPC timeout')), '42', AUTHOR)).resolves.toBeUndefined();
    // An adapter without the capability.
    await expect(assertAuthorIsContextGraphPublisher({}, '42', AUTHOR)).resolves.toBeUndefined();
  });

  it('does not ask for local publishes, unusable ids or a missing author', async () => {
    const chain = gate(false);
    await assertAuthorIsContextGraphPublisher(chain, 'devnet-test', AUTHOR);
    await assertAuthorIsContextGraphPublisher(chain, '0', AUTHOR);
    await assertAuthorIsContextGraphPublisher(chain, '-3', AUTHOR);
    await assertAuthorIsContextGraphPublisher(chain, '42', undefined);
    await assertAuthorIsContextGraphPublisher(chain, '42', 'not-an-address');
    expect(chain.calls).toEqual([]);
  });
});
