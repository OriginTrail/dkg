// SPDX-License-Identifier: Apache-2.0

/**
 * Who signs the author's statement about a share: the author's key on the node, or the external signer that holds it,
 * which a share waits for at most a second, and only once in ten minutes when it does not answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import type { AuthorSigner, ExternalAuthorSigners } from '@origintrail-official/dkg-chain';
import { isShareStatementOf, type ShareStatementTerms } from '@origintrail-official/dkg-publisher';
import { EXTERNAL_STATEMENT_PAUSE_MS, EXTERNAL_STATEMENT_TIMEOUT_MS, signShareStatement } from '../src/share-statement-signer.js';

const DEPLOYMENT = 'evm:31337/0x00000000000000000000000000000000000000c3';
const AUTHOR = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const SECOND = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const termsOf = (author: string): ShareStatementTerms => ({
  contextGraphId: 'graph', kaUal: `did:dkg:evm:31337/${author.toLowerCase()}/7`, assertionVersion: '1', publicDigest: `sha256:${'ab'.repeat(32)}`,
  publicTripleCount: 1, privateTripleCount: 0, timestampMs: 1_800_000_000_000, publisherPeerId: 'peer', shareOperationId: 'op', accessPolicy: 'public', allowedPeers: [],
});
const TERMS = termsOf(AUTHOR.address);
const never = () => new Promise<never>(() => {});

/** An external signer that holds both keys, and signs as `sign` says. */
function externalSigner(sign: (message: string | Uint8Array, key: ethers.Wallet) => Promise<string>) {
  const signMessage = vi.fn(sign);
  const signerFor = vi.fn(async (address: string): Promise<AuthorSigner | undefined> => {
    const key = [AUTHOR, SECOND].find((held) => held.address.toLowerCase() === address.toLowerCase());
    return key && { address: key.address, signTypedData: never, signMessage: (message) => signMessage(message, key) };
  });
  return { authors: { addresses: [AUTHOR.address, SECOND.address], signerFor, firstSignerOf: never } satisfies ExternalAuthorSigners, signMessage, signerFor };
}

describe('the author\'s statement about a share', () => {
  let time = 0;
  const now = () => time;
  const pauses: string[] = [];
  const keys = (authors?: ExternalAuthorSigners, onNode?: ethers.Wallet, deploymentId: string | undefined = DEPLOYMENT) => ({
    deploymentId, authors, onPause: (reason: string) => { pauses.push(reason); },
    keyOnNode: (address: string) => (onNode?.address.toLowerCase() === address.toLowerCase() ? onNode.privateKey.slice(2) : undefined),
  });
  beforeEach(() => { vi.useFakeTimers(); time = 0; pauses.length = 0; });
  afterEach(() => { vi.useRealTimers(); });

  it('is signed with the author\'s key on the node, and the external signer is not asked', async () => {
    const { authors, signerFor } = externalSigner((message, key) => key.signMessage(message));
    expect(isShareStatementOf(DEPLOYMENT, TERMS, await signShareStatement(keys(authors, AUTHOR), TERMS, now))).toBe(true);
    expect(signerFor).not.toHaveBeenCalled();
  });

  it('is signed by the external signer that holds the author\'s key', async () => {
    const { authors } = externalSigner((message, key) => key.signMessage(message));
    expect(isShareStatementOf(DEPLOYMENT, TERMS, await signShareStatement(keys(authors), TERMS, now))).toBe(true);
    expect(pauses).toEqual([]);
  });

  it('is left out where nobody holds the author\'s key, and for a chain without a deployment', async () => {
    const { authors, signMessage } = externalSigner((message, key) => key.signMessage(message));
    const unknown = termsOf(`0x${'33'.repeat(20)}`);
    expect(await signShareStatement(keys(), TERMS, now)).toBeUndefined();
    expect(await signShareStatement(keys(authors), unknown, now)).toBeUndefined();
    expect(await signShareStatement({ ...keys(authors, AUTHOR), deploymentId: undefined }, TERMS, now)).toBeUndefined();
    expect(signMessage).not.toHaveBeenCalled();
    // An author it does not hold is no failure: the next one is asked for.
    expect(await signShareStatement(keys(authors), TERMS, now)).toBeDefined();
    expect(pauses).toEqual([]);
  });

  it.each<[string, (message: string | Uint8Array, key: ethers.Wallet) => Promise<string>]>([
    ['that does not answer', never],
    ['that fails', async () => { throw new Error('locked'); }],
    ['that signs with another key', (message) => SECOND.signMessage(message)],
    ['that answers something else', async () => '0x1234'],
  ])('is not waited for longer than a second from an external signer %s, and not asked for again for ten minutes', async (what, sign) => {
    let answers = sign;
    const { authors, signMessage } = externalSigner((message, key) => answers(message, key));
    let settled: unknown = 'waiting';
    const first = signShareStatement(keys(authors), TERMS, now).then((statement) => { settled = statement; });
    if (what === 'that does not answer') {
      await vi.advanceTimersByTimeAsync(EXTERNAL_STATEMENT_TIMEOUT_MS - 1);
      expect(settled).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
    }
    await first;
    expect(settled).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(pauses).toHaveLength(1);

    // Neither for this author nor for another one of the same signer, also when it would answer by now.
    answers = (message, key) => key.signMessage(message);
    time = EXTERNAL_STATEMENT_PAUSE_MS - 1;
    for (const terms of [TERMS, termsOf(SECOND.address)]) expect(await signShareStatement(keys(authors), terms, now)).toBeUndefined();
    expect(signMessage).toHaveBeenCalledTimes(1);
    // A key on the node signs all the same.
    expect(await signShareStatement(keys(authors, AUTHOR), TERMS, now)).toBeDefined();

    time = EXTERNAL_STATEMENT_PAUSE_MS;
    expect(isShareStatementOf(DEPLOYMENT, TERMS, await signShareStatement(keys(authors), TERMS, now))).toBe(true);
    expect(pauses).toHaveLength(1);
  });

  it('counts the look-up of the key as part of the second', async () => {
    const { authors, signerFor } = externalSigner((message, key) => key.signMessage(message));
    signerFor.mockImplementationOnce(never);
    const first = signShareStatement(keys(authors), TERMS, now);
    await vi.advanceTimersByTimeAsync(EXTERNAL_STATEMENT_TIMEOUT_MS);
    expect(await first).toBeUndefined();
    expect(await signShareStatement(keys(authors), TERMS, now)).toBeUndefined();
    expect(signerFor).toHaveBeenCalledTimes(1);
  });
});
