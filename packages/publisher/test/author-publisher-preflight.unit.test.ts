// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 (ContextGraphs 10.1.0): the publisher asks the author gate before it collects
 * ACKs, refuses an unlisted author with a typed error, and otherwise leaves
 * the decision to the chain.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import {
  AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER_CODE,
  AuthorNotContextGraphPublisherError,
  assertAuthorIsContextGraphPublisher,
} from '../src/author-publisher-preflight.js';

const AUTHOR = '0x8ba1f109551bd432803012645ac136ddd64dba72';

function gate(answer: boolean | undefined | Error) {
  const calls: Array<[bigint, string]> = [];
  return {
    calls,
    async isAuthorizedAuthor(contextGraphId: bigint, author: string): Promise<boolean | undefined> {
      calls.push([contextGraphId, author]);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

describe('assertAuthorIsContextGraphPublisher', () => {
  it('refuses an author the graph does not list, with a typed, checksummed error', async () => {
    const chain = gate(false);
    const refusal = await assertAuthorIsContextGraphPublisher(chain, '42', AUTHOR).catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(AuthorNotContextGraphPublisherError);
    const error = refusal as AuthorNotContextGraphPublisherError;
    expect(error.code).toBe(AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER_CODE);
    expect(error.contextGraphId).toBe(42n);
    expect(error.authorAddress).toBe(ethers.getAddress(AUTHOR));
    expect(error.message).toContain('not on the publisher list of context graph 42');
    expect(chain.calls).toEqual([[42n, AUTHOR]]);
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
