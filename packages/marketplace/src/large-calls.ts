// SPDX-License-Identifier: Apache-2.0

/**
 * Large calls (OT-RFC-27): calls to a model past what `serve` takes, 512 KiB or 256 messages, for models whose
 * context holds more. What both ends share is here: the terms a seller states, the units such a call may set aside,
 * the question a buyer asks before it signs one, and the room a node has for them.
 *
 * - **Stated by the seller.** A seller takes large calls for a service once its operator names the model's context in
 *   tokens. Its quotes then carry `large`: that context, the largest call in bytes, and the most units its input may
 *   count. A seller whose quote has no `large` is sent `serve`'s sizes alone.
 * - **On a protocol of their own.** `serve-large` is answered only by a seller that takes large calls, so an older node
 *   is never sent one. `serve` stays as it is.
 * - **Asked for first.** A signed call counts at its most value until its nonce lands, whatever comes back. So the buyer
 *   first asks, in a quote, whether the seller takes this call now: a question signed by the session key as text, which
 *   no contract takes for a request. It names its purpose, the chain, the seller, the peer that asks, the subscription,
 *   the service, the call's size, messages and most units, the time, and `call: none`. The seller answers `ready`, true
 *   once it keeps a place for that peer (seller-large.ts), or false and why. The buyer signs its request only after a
 *   true one. When it sends a call it has signed once more, its question names that call by the request's digest, so
 *   the seller never takes a new call for one it has.
 * - **Its units.** A model's input is never more than its context, so a large call sets aside the smaller of its bytes
 *   and the seller's `maxInputUnits`, never less than `serve`'s size in bytes. Up to that size it is the bytes, as for
 *   every other call. Seller and buyer both count by the terms the seller gave with the place.
 * - **Its time.** The buyer waits `serveTimeoutMs`, less than the five minutes after which HTTP clients commonly stop
 *   waiting for an answer to begin, and its request expires then. The seller counts from the call's first byte and by
 *   that expiry, so its answer comes before the buyer stops waiting, also for a call sent a second time.
 */
import { getHeapStatistics } from 'node:v8';
import { ethers } from 'ethers';
import type { MarketplaceDomain } from '@origintrail-official/dkg-chain';
import { inputUnitsBound } from './seller-bounds.js';
import { CALL_MESSAGES, PEER_LIMITS, type InferenceBody, type LargeAsk, type LargeTerms } from './wire.js';

/** The numbers of large calls, in one place. */
export const LARGE_CALLS = Object.freeze({
  /** The largest call any seller takes, the envelope included. */
  maxBytes: 5 * 1024 * 1024,
  /** Bytes allowed per token of context: English with JSON's escapes takes a little over four. */
  bytesPerToken: 5,
  /** How far the input units go past the stated context, in percent: a backend's own template and tools. */
  unitsMarginPercent: 5,
  /** What a call's signed request and field names add to its body, at most. */
  requestBytes: 1024,
  /** How long a buyer waits for an answer, from sending the call, every try of it included. */
  serveTimeoutMs: 270_000,
  /** By when the seller answers, from the call's first byte, and how long before the request expires. */
  answeredByMs: 250_000,
  beforeExpiryMs: 20_000,
  /** The longest a backend takes, and the least it is given: with less left, the call is refused before it runs. */
  backendMs: 210_000,
  leastBackendMs: 60_000,
  /** How long a buyer whose call broke off asks for a place again: a seller that restarts, or a line that dropped, takes a while. */
  askAgainForMs: 60_000,
  /** How long a place waits for a call that broke off: longer than its buyer asks, its last question's answer included. */
  brokenOffMs: 75_000,
});

/**
 * The most a setting may state as a model's context, in tokens. A large call holds its most units until its nonce lands
 * or its epoch ends, about twice what a call of `serve`'s size may; a longer context would hold more.
 */
export const MAX_CONTEXT_TOKENS = 1_048_576;

/** What a seller states for a model whose context is `contextTokens`. */
export function largeTermsOf(contextTokens: number): LargeTerms {
  return {
    contextTokens,
    maxBytes: Math.min(LARGE_CALLS.maxBytes, Math.max(PEER_LIMITS.serveRequestBytes, contextTokens * LARGE_CALLS.bytesPerToken)),
    maxInputUnits: Math.ceil((contextTokens * (100 + LARGE_CALLS.unitsMarginPercent)) / 100),
  };
}

/** The most units a call's input can take, under the terms of the place it is served in, if any. */
export function inputUnitsUnder(body: InferenceBody, terms: LargeTerms | undefined): bigint {
  const units = inputUnitsBound(body);
  if (!terms) return units;
  const most = BigInt(Math.max(terms.maxInputUnits, PEER_LIMITS.serveRequestBytes));
  return units < most ? units : most;
}

/** A call's size as its gateway knows it before it is signed: with its signed request, at most, and its messages. */
export interface CallSize {
  bytes: number;
  messages: number;
}

/** Whether a call goes as a large one: past `serve`'s size with the envelope, or past its messages. */
export const isLargeCall = (size: CallSize): boolean =>
  size.bytes + PEER_LIMITS.envelopeBytes > PEER_LIMITS.serveRequestBytes || size.messages > CALL_MESSAGES;

/** Whether a seller's terms take a call of `size`; without terms it takes only calls that are not large. */
export const takesSize = (terms: LargeTerms | undefined, size: CallSize): boolean =>
  !isLargeCall(size) || (terms !== undefined && size.bytes + PEER_LIMITS.envelopeBytes <= terms.maxBytes);

/** The largest body a client may send for a seller's terms, with room for the signed request and the envelope. */
export const largestBodyFor = (terms: Pick<LargeTerms, 'maxBytes'> | undefined): number =>
  (terms?.maxBytes ?? PEER_LIMITS.serveRequestBytes) - 2 * PEER_LIMITS.envelopeBytes;

/** A question as it is signed: all of `LargeAsk` but its signature, and whom it is from and for. */
export type AskTerms = Omit<LargeAsk, 'signature'> & { serviceId: string; seller: bigint; peerId: string };

/** The question's text: one line per term, so that no two questions read alike. */
export function askText(domain: MarketplaceDomain, ask: AskTerms): string {
  return [
    'DKG marketplace: may I send a large call? This is no request and pays for nothing.',
    `chain: ${domain.chainId}`,
    `settlement: ${domain.verifyingContract.toLowerCase()}`,
    `seller: ${ask.seller}`,
    `peer: ${ask.peerId}`,
    `subscription: ${ask.subscriptionId.toLowerCase()}`,
    `service: ${ask.serviceId.toLowerCase()}`,
    `bytes: ${ask.bytes}`,
    `messages: ${ask.messages}`,
    `units: ${ask.maxUnits}`,
    `call: ${ask.call ?? 'none'}`,
    `at: ${ask.askedAt}`,
  ].join('\n');
}

/** The session key's signature over the question: a personal message (EIP-191), never the typed data of a request. */
export function signAsk(sessionKey: ethers.Wallet, domain: MarketplaceDomain, ask: AskTerms): string {
  return sessionKey.signMessageSync(askText(domain, ask));
}

/** Who signed a question; `null` for a signature that recovers to nobody. */
export function askSigner(domain: MarketplaceDomain, ask: AskTerms, signature: string): string | null {
  try {
    return ethers.verifyMessage(askText(domain, ask), signature);
  } catch {
    return null;
  }
}

/** One large call at once for each of these bytes of heap: a call of 5 MiB holds about a tenth of it, in all its forms. */
const HEAP_PER_CALL = 256 * 1024 * 1024;

/** How many large calls a node holds at once by its heap's limit: at least 2, at most 16. */
export function largeCallsAtOnce(heapBytes = getHeapStatistics().heap_size_limit): number {
  return Math.min(16, Math.max(2, Math.floor(heapBytes / HEAP_PER_CALL)));
}

/** The large calls a node holds in memory, those it buys and those it sells in one count. */
export class LargeRoom {
  private taken = 0;

  constructor(readonly limit = largeCallsAtOnce()) {}

  get free(): number {
    return this.limit - this.taken;
  }

  /** Take room for one call; what gives it back, once; `undefined` with no room left. */
  take(): (() => void) | undefined {
    if (this.taken >= this.limit) return undefined;
    this.taken++;
    let held = true;
    return () => {
      if (held) this.taken--;
      held = false;
    };
  }
}

/** This node's room, shared by its gateway and its seller. */
export const NODE_LARGE_ROOM = new LargeRoom();
