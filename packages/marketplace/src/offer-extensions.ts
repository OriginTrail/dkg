// SPDX-License-Identifier: Apache-2.0

/**
 * What the seller paid to keep its offers stored (OT-RFC-27): each extension
 * of an offer's Knowledge Asset the offer job sends, with the TRAC it paid,
 * kept in `offer-extensions.jsonl` beside the seller's files, one record per
 * transaction, so the earnings can say what selling cost. Extensions paid
 * before this record was kept are not in it. Older releases do not read the
 * file.
 */
import { join } from 'node:path';
import { Journal } from './journal.js';

export const OFFER_EXTENSIONS_FILE = 'offer-extensions.jsonl';

/** One extension: the epoch it was paid in, the service and asset, the TRAC it paid, and the epoch the asset now lasts to. */
export interface OfferExtension {
  epoch: number;
  serviceId: string;
  kaId: string;
  /** TRAC wei. */
  tokenAmount: string;
  endEpoch: number;
  txHash: string;
}

const journalIn = (dir: string) => new Journal<OfferExtension>(join(dir, OFFER_EXTENSIONS_FILE));

/** Keep an extension the offer job paid for, once: one kept before, under any of its `hashes`, is left as it is. */
export async function keepOfferExtension(dir: string, extension: OfferExtension, hashes: readonly string[] = []): Promise<void> {
  const journal = journalIn(dir);
  if ((await journal.read()).some((kept: OfferExtension | null) => !!kept && [extension.txHash, ...hashes].includes(kept.txHash))) return;
  await journal.append(extension);
}

/** The extensions paid in `epoch`: how many, and the TRAC they paid together. A line without a whole TRAC amount is left out. */
export async function offerExtensionsIn(dir: string, epoch: number): Promise<{ extended: number; trac: bigint }> {
  const paid = (await journalIn(dir).read()).filter((e: unknown): e is OfferExtension => typeof e === 'object' && e !== null
    && (e as OfferExtension).epoch === epoch && typeof (e as OfferExtension).tokenAmount === 'string' && /^\d+$/.test((e as OfferExtension).tokenAmount));
  return { extended: paid.length, trac: paid.reduce((sum, e) => sum + BigInt(e.tokenAmount), 0n) };
}
