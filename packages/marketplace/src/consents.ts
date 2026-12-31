// SPDX-License-Identifier: Apache-2.0

/**
 * The consents the buyer wallet signs to a grant on an account another owner
 * holds (OT-RFC-27), kept in `consents.json` beside the plan, the latest one
 * per account, so the account read can say what became of each:
 *   - **waiting** while the account's grant nonce is still the consent's and
 *     its expiry is ahead, for the owner to send it;
 *   - **checking** once the account's grant nonce moved past it, while the
 *     chain does not tell with which terms: the read of the grants failed, or
 *     took longer than the account read waits, or a grant at its nonce is in
 *     place that no `BuyerAdded` the node read names;
 *   - **added** once a grant to the buyer wallet consumed the consent's nonce
 *     with the consent's terms, and still once a later grant took its place;
 *   - **stale** once the account's grant nonce moved past it without that, or
 *     its expiry came unsent, which the contract refuses: the owner can no
 *     longer send it, and a new consent is needed. Another consent signed at
 *     the same nonce, landed in its place, is one way. When the chain's time
 *     cannot be read, a consent not sent is read by its nonce alone.
 * Which consent a grant was added with, the digest its `BuyerAdded` carries
 * tells, not its limits now, which its owner may have changed since, nor its
 * nonce: two consents can be signed at one nonce, and the owner sends one.
 * A consent is the signed terms of a grant, for its owner to send; it holds no
 * key. The file is replaced whole, with mode 0600, as the buyer's files are.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ethers } from 'ethers';
import type { MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { writeDurably } from './journal.js';
import { ACCOUNT_LIST_WAIT_MS } from './views.js';

/** A consent as signed: the grant's terms at the account's grant nonce, their digest, and the buyer wallet's signature. */
export interface Consent {
  terms: { accountId: string; buyer: string; maxCostPerEpoch: string; expiresAt: number; nonce: string };
  digest: string;
  buyerSignature: string;
}

/** A consent this node signed, and what became of it. */
export interface ConsentSigned {
  accountId: string;
  /** When it was signed, in seconds. */
  at: number;
  maxCostPerEpoch: string;
  maxCostPerEpochTrac: string;
  expiresAt: number;
  state: 'waiting' | 'checking' | 'added' | 'stale';
  consent: Consent;
}

const FILE = 'consents.json';

type Kept = Record<string, { at: number; consent: Consent }>;

async function readKept(dir: string): Promise<Kept> {
  try {
    return JSON.parse(await readFile(join(dir, FILE), 'utf8')) as Kept;
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return {};
    throw err;
  }
}

/** The writes of each directory's file, one at a time: each reads the file and writes it whole. */
const writes = new Map<string, Promise<unknown>>();

/** Keep a consent the buyer wallet signed, at `at` in seconds, in place of the one kept for its account before. */
export function keepConsent(dir: string, consent: Consent, at: number): Promise<void> {
  const write = (writes.get(dir) ?? Promise.resolve()).then(async () => {
    const kept = await readKept(dir);
    kept[consent.terms.accountId] = { at, consent };
    await writeDurably(join(dir, FILE), `${JSON.stringify(kept, null, 2)}\n`);
  });
  writes.set(dir, write.catch(() => undefined));
  return write;
}

/**
 * The digest of the terms the grant to the buyer wallet that consumed the consent's nonce was added with: `null` when
 * the chain says no such grant consumed it, and `undefined` when it does not tell within `waitMs`, or the read fails.
 * A read still going on keeps what it reads, for a later view.
 */
async function addedWith(chain: MarketplaceChainAdapter, consent: Consent, waitMs: number): Promise<string | null | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    const read = chain.grantDigest(BigInt(consent.terms.accountId), consent.terms.buyer, BigInt(consent.terms.nonce));
    return await Promise.race([read.catch(() => undefined), waited]);
  } finally {
    clearTimeout(timer);
  }
}

/** The consents kept, newest first, each with what became of it on chain, waiting `waitMs` at most to tell which landed. */
export async function consentsView(chain: MarketplaceChainAdapter, dir: string, waitMs = ACCOUNT_LIST_WAIT_MS): Promise<ConsentSigned[]> {
  const kept = Object.values(await readKept(dir)).sort((a, b) => b.at - a.at);
  if (kept.length === 0) return [];
  const now = await chain.getEpochTimes().then((t) => t.now, () => undefined);
  return Promise.all(kept.map(async ({ at, consent }): Promise<ConsentSigned> => {
    const accountId = BigInt(consent.terms.accountId);
    const nonce = BigInt(consent.terms.nonce);
    const [grant, next] = await Promise.all([chain.getGrant(accountId, consent.terms.buyer), chain.grantNonce(accountId)]);
    const expired = now !== undefined && consent.terms.expiresAt <= now;
    let state: ConsentSigned['state'] = next === nonce && !expired ? 'waiting' : 'stale';
    if (grant?.nonce === nonce || next > nonce) {
      // Its nonce is spent. The grant that spent it, if it was the buyer wallet's, tells with which terms, whether it is
      // in place or a later one is: the consent's, or another consent's signed at that nonce. Until the chain tells,
      // checking; and so while the grant in place is at its nonce, which a grant to the buyer wallet spent.
      const digest = await addedWith(chain, consent, waitMs);
      if (digest !== undefined && digest !== null && digest.toLowerCase() === consent.digest.toLowerCase()) state = 'added';
      else if (digest === undefined || (digest === null && grant?.nonce === nonce)) state = 'checking';
      else state = 'stale';
    }
    return {
      accountId: consent.terms.accountId,
      at,
      maxCostPerEpoch: consent.terms.maxCostPerEpoch,
      maxCostPerEpochTrac: ethers.formatEther(BigInt(consent.terms.maxCostPerEpoch)),
      expiresAt: consent.terms.expiresAt,
      state,
      consent,
    };
  }));
}
