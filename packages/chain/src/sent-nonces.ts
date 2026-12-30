// SPDX-License-Identifier: Apache-2.0
import { signerWalletKey } from './signer-wallet-key.js';

/**
 * The next nonce each wallet of this node should get, known from what the node sent.
 *
 * A write is prepared from what one endpoint says: the wallet's pending transaction count and a gas
 * estimate over its state, the TRAC allowance included. A public endpoint is often several servers,
 * and one of them may be a transaction or two behind. A write prepared there is refused as "nonce
 * too low", and with only its nonce put right it would still rest on an estimate from before the
 * wallet's last transaction: an allowance that is used up by now makes it revert, for gas.
 *
 * So an endpoint whose count is below the number remembered here prepares nothing. The next one is
 * asked, then all of them again after a pause. The count is read before the estimate, so an endpoint
 * that catches up in between can't pair an old estimate with a new nonce.
 *
 * The remembered number itself is never signed, which is why an accepted broadcast is enough to
 * remember. Should that transaction be dropped, its block be removed or a local chain start over,
 * no endpoint catches up; after `NONCE_WAIT_MS` the number is forgotten, and the write is prepared
 * from the endpoint's own count and leaves no gap below it.
 */

import { ethers } from 'ethers';
import type { EvmSigner } from './evm-signer.js';
import { isRetryableRpcError, sleep } from './evm-adapter-rpc.js';
import { withRpcRequestTimeout } from './rpc-request-transport.js';

/** How long a write waits for an endpoint to catch up. */
export const NONCE_WAIT_MS = 10_000;

const NONCES_KEPT = 100;

/** The pause before each new round over the endpoints; the last one repeats. */
const ROUND_PAUSES_MS = [0, 250, 500, 1_000];

/** An endpoint that has not seen this wallet's last transaction yet, so it can't prepare the next. */
export class WalletCountBehindError extends Error {
  constructor(readonly nonce: number, atLeast: number) {
    super(`the endpoint gave nonce ${nonce}, but this wallet's transactions up to ${atLeast - 1} are sent`);
    this.name = 'WalletCountBehindError';
  }
}

/** The smallest nonce one write may be prepared at, and the time left to find an endpoint that gives it. */
export class NonceWait {
  /** Set by the first endpoint that is behind; no limit applies before. */
  private deadlineMs = Infinity;

  constructor(private atLeast: number) {}

  get started(): boolean {
    return this.deadlineMs !== Infinity;
  }

  /** `timeoutMs`, or what is left of the wait if that is less. */
  limit(timeoutMs: number): number {
    return Math.max(1, Math.min(timeoutMs, this.deadlineMs - Date.now()));
  }

  /** The wallet's pending count on this signer's endpoint; throws when the endpoint is behind. */
  async readNonce(signer: EvmSigner, label: string, timeoutMs: number): Promise<number> {
    const nonce = await withRpcRequestTimeout(this.limit(timeoutMs), label, () => signer.getNonce('pending'));
    if (nonce >= this.atLeast) return nonce;
    if (!this.started) this.deadlineMs = Date.now() + NONCE_WAIT_MS;
    throw new WalletCountBehindError(nonce, this.atLeast);
  }

  /** From here on any count will do, without a limit. */
  giveUp(): void {
    this.atLeast = 0;
    this.deadlineMs = Infinity;
  }
}

export class SentNonces {
  private readonly next = new Map<string, number>();
  /** The latest nonces, and for a registration the hash of its data. */
  private readonly uses = new Map<string, Array<{ nonce: number; registration?: string }>>();

  /**
   * An endpoint accepted this wallet's transaction. Called in the wallet's lane, so the latest call
   * is right even when it is lower than the one before: the chain has then gone back.
   */
  accepted(address: string, nonce: number | undefined): void {
    address = signerWalletKey(address);
    if (nonce === undefined) return;
    this.next.set(address, nonce + 1);
    this.used(address, { nonce });
  }

  /** The same for a registration, which can be sent again when the wallet has sent more after it. */
  acceptedRegistration(address: string, nonce: number | undefined, data: string): void {
    address = signerWalletKey(address);
    if (nonce === undefined) return;
    this.next.set(address, Math.max(this.next.get(address) ?? 0, nonce + 1));
    this.used(address, { nonce, registration: ethers.keccak256(data) });
  }

  /** Did the nonce last go to anything but this registration? Sending it again could push that out. */
  usedByAnother(address: string, nonce: number, data: string): boolean {
    address = signerWalletKey(address);
    const last = this.uses.get(address)?.filter((use) => use.nonce === nonce).at(-1);
    return last !== undefined && last.registration !== ethers.keccak256(data);
  }

  private used(address: string, use: { nonce: number; registration?: string }): void {
    this.uses.set(address, [...this.uses.get(address) ?? [], use].slice(-NONCES_KEPT));
  }

  /**
   * Prepare a write of this wallet on an endpoint that has seen its last transaction, if there is
   * one in time. `prepare` is one full preparation over the endpoints. Runs in the wallet's lane,
   * before the signature.
   */
  async prepare<T>(address: string, label: string, prepare: (wait?: NonceWait) => Promise<T>): Promise<T> {
    address = signerWalletKey(address);
    const atLeast = this.next.get(address);
    if (atLeast === undefined) return prepare();
    const wait = new NonceWait(atLeast);
    for (let round = 0; ; round += 1) {
      try {
        return await prepare(wait);
      } catch (err) {
        // While waiting, endpoints that fail are waited for like those that are behind.
        if (!(err instanceof WalletCountBehindError) && !(wait.started && isRetryableRpcError(err))) throw err;
        if (round === 0) console.warn(`[chain] ${label}: ${(err as Error).message}; asking again`);
      }
      const pause = ROUND_PAUSES_MS[Math.min(round, ROUND_PAUSES_MS.length - 1)];
      if (wait.limit(pause + 1) <= pause) break;
      await sleep(pause);
    }
    console.warn(`[chain] ${label}: no RPC endpoint has caught up; going on with what they give`);
    // One wait is enough: if this write fails, the next one doesn't wait for the same transaction.
    this.next.delete(address);
    wait.giveUp();
    return prepare(wait);
  }
}
