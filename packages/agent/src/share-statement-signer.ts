// SPDX-License-Identifier: Apache-2.0

/**
 * Who signs the author's statement about a share (`share-author-statement.ts` in the publisher).
 *
 * The key of the asset's author, held on the node, signs it at once. An external signer that holds the author's key is
 * asked for it as well, but a share does not wait for it: it has {@link EXTERNAL_STATEMENT_TIMEOUT_MS}, its look-up of
 * the key included. After a request that failed or took longer, it is asked for no statement for
 * {@link EXTERNAL_STATEMENT_PAUSE_MS}. Without a statement the share goes out as before.
 */

import type { ExternalAuthorSigners } from '@origintrail-official/dkg-chain';
import {
  compactShareStatement, isShareStatementOf, shareStatementAuthor, shareStatementText, type ShareStatementTerms,
} from '@origintrail-official/dkg-publisher';
import { agentKeyWallet, externalAuthorSignerFor } from './author-signer.js';

export const EXTERNAL_STATEMENT_TIMEOUT_MS = 1_000;
export const EXTERNAL_STATEMENT_PAUSE_MS = 10 * 60_000;

export interface ShareStatementKeys {
  /** Names the chain and its contracts; without it nothing is stated. */
  readonly deploymentId: string | undefined;
  readonly authors: ExternalAuthorSigners | undefined;
  keyOnNode(address: string): string | undefined;
  /** An external signer gave no statement in time. */
  onPause?(reason: string): void;
}

/** Per external signer, whichever of its keys was asked for: until when it is left alone. */
const pausedUntil = new WeakMap<ExternalAuthorSigners, number>();

async function withinLimit<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${EXTERNAL_STATEMENT_TIMEOUT_MS} ms`)), EXTERNAL_STATEMENT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** The author's signature over the terms, or nothing. Never throws. */
export async function signShareStatement(
  { deploymentId, authors, keyOnNode, onPause }: ShareStatementKeys, terms: ShareStatementTerms, now: () => number = () => performance.now(),
): Promise<Uint8Array | undefined> {
  if (!deploymentId) return undefined;
  let external: ExternalAuthorSigners | undefined;
  try {
    const author = shareStatementAuthor(terms);
    const text = shareStatementText(deploymentId, terms);
    const key = keyOnNode(author);
    if (key) return compactShareStatement(await agentKeyWallet(key).signMessage(text));
    if (authors === undefined || now() < (pausedUntil.get(authors) ?? -Infinity)) return undefined;
    external = authors;
    const signature = await withinLimit((async () => (await externalAuthorSignerFor(authors, author))?.signMessage(text))());
    if (signature === undefined) return undefined; // It does not hold this author's key.
    const statement = compactShareStatement(signature);
    if (!isShareStatementOf(deploymentId, terms, statement)) throw new Error('the signature is not the author\'s');
    return statement;
  } catch (error) {
    if (external !== undefined) {
      pausedUntil.set(external, now() + EXTERNAL_STATEMENT_PAUSE_MS);
      onPause?.(error instanceof Error ? error.message : String(error));
    }
    return undefined;
  }
}
