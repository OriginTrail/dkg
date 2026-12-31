// What the operational wallets can pay for, together. The node has no fixed
// wallet for gas or for offers: it sends each landing, offer and extension
// from an operational wallet that has what that send needs, so a job is
// covered when any one of them can pay it.
import type { OperationalWallet } from '../api/pending-types.js';

const hasGas = (w: OperationalWallet): boolean => BigInt(w.eth) > 0n;

/** Whether any operational wallet holds ETH for gas. */
export const anyGas = (wallets: readonly OperationalWallet[]): boolean => wallets.some(hasGas);

/** The most TRAC any operational wallet with gas holds: what one offer can be paid from. */
export function bestTrac(wallets: readonly OperationalWallet[]): bigint {
  return wallets.filter(hasGas).reduce((best, w) => (BigInt(w.trac) > best ? BigInt(w.trac) : best), 0n);
}

/** Whether one operational wallet holds both the gas and the TRAC an offer costs. */
export const canPayOffer = (wallets: readonly OperationalWallet[], offerCost: string | bigint): boolean => bestTrac(wallets) >= BigInt(offerCost);

/** The ETH of every operational wallet together, in ETH. */
export function ethTogether(wallets: readonly OperationalWallet[]): string {
  const wei = wallets.reduce((s, w) => s + BigInt(w.eth), 0n);
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}
