// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a Conviction Account can pay for services before any grant is
 * looked at, as the contracts tell it (OT-RFC-27): the buyer's checks and the
 * accounts view read it from here.
 */
import { ethers } from 'ethers';
import { HubContractNotFoundError, type MarketplaceChainAdapter, type V10PublishingConvictionAccountInfo } from '@origintrail-official/dkg-chain';

/**
 * The last argument of an `InsufficientAllowance` refusal for an account
 * scheduled in full, whose base pays for services only up to a cap per billing
 * window: the contracts' own four arguments come first, `available` being what
 * the cap leaves of the window's base, and the top-up buffer. The base comes
 * again with the next window; a top-up adds to the buffer at once.
 */
export const BASE_CAPPED = 'baseCapped';

/** Whether an account can pay for services before any grant is looked at, and what it pays from. */
export interface AccountStanding {
  /**
   * Why it cannot, as the contracts refuse it: scheduled in full while the
   * registered builds refuse such an account, a treasury wired while they
   * refuse every funding then, or service spending off; `null` when none holds.
   */
  refusal: { code: string; args: string[] } | null;
  /**
   * It is live, scheduled in full, and the builds serve it: it pays for services from its window's base up to the
   * cap per window, which `currentWindowAllowance` reports as the base left, and then from its top-up buffer.
   */
  baseCapped: boolean;
}

/**
 * The account's standing at `now`, the latest block's time. An account that
 * PublishingConviction 10.0.8 or 10.1.0 scheduled in full is one whose lock
 * is live and whose cursor is at the lock, as the contracts tell it. Once
 * `ServiceSubscriptions` 1.4.0 or later and `PublishingConviction` 10.4.0 or
 * later are registered, it pays for services from its window's base, up to the
 * cap per window the Hub owner sets (0 when they are deployed), and then from
 * its top-up buffer, as `currentWindowAllowance` reports; before that it is
 * refused. While a protocol treasury is set, every account is refused unless
 * `ServiceSubscriptions` 1.5.0 or later and `PublishingConviction` 10.5.0 or
 * later are registered, which fund it and pay the treasury fee
 * (`chargesTreasuryFee`). Throws when a version cannot be read for any reason
 * other than the two that mean an older build (see `versionOrOlder`), so a
 * read that fails never lets an account pay.
 */
export async function accountStanding(
  chain: MarketplaceChainAdapter,
  accountId: bigint,
  account: V10PublishingConvictionAccountInfo,
  now: number,
): Promise<AccountStanding> {
  // An expired account is past the test, and neither the lock nor a version is read for it.
  const scheduled = now < account.expiresAtTimestamp
    && account.lastSettledWindow >= (await chain.getConvictionAccountLockDurationEpochs(accountId));
  if (scheduled && !(await servesScheduledAccounts(chain))) {
    return { refusal: { code: 'EmissionAlreadyScheduled', args: [String(accountId)] }, baseCapped: false };
  }
  const standing = (refusal: AccountStanding['refusal']): AccountStanding => ({ refusal, baseCapped: scheduled });
  const treasury = await chain.getProtocolTreasury();
  if (treasury !== ethers.ZeroAddress && !(await chargesTreasuryFee(chain))) {
    return standing({ code: 'ServiceFundingPausedTreasuryWired', args: [treasury] });
  }
  const spending = await chain.getServiceSpending(accountId);
  if (spending.enabledAt === 0 || spending.owner !== ethers.getAddress(account.owner)) {
    return standing({ code: 'ServiceSpendingDisabled', args: [String(accountId)] });
  }
  return standing(null);
}

/**
 * Whether the Hub names a `ServiceSubscriptions` 1.4.0 or later and a
 * `PublishingConviction` 10.4.0 or later: the pair that funds an account
 * scheduled in full from its base within the cap and its top-up buffer, which
 * neither does alone. `ServiceSubscriptions` is read first, and
 * `PublishingConviction` only when it is new enough. 1.3.0 and 10.3.0, which
 * paid from the buffer alone, were never released, and count as older.
 */
async function servesScheduledAccounts(chain: MarketplaceChainAdapter): Promise<boolean> {
  return versionAtLeast(await versionOrOlder(() => chain.getServiceSubscriptionsVersion()), [1, 4, 0])
    && versionAtLeast(await versionOrOlder(() => chain.getPublishingConvictionVersion()), [10, 4, 0]);
}

/**
 * Whether the Hub names a `ServiceSubscriptions` 1.5.0 or later and a
 * `PublishingConviction` 10.5.0 or later: the pair that funds an account and
 * tops it up while a protocol treasury is set, and pays the treasury fee out
 * of the vault. Each older build refuses such a funding on its own
 * (`ServiceFundingPausedTreasuryWired`), so both must be new.
 * `ServiceSubscriptions` is read first, and `PublishingConviction` only when
 * it is new enough. Read only while a treasury is set.
 */
async function chargesTreasuryFee(chain: MarketplaceChainAdapter): Promise<boolean> {
  return versionAtLeast(await versionOrOlder(() => chain.getServiceSubscriptionsVersion()), [1, 5, 0])
    && versionAtLeast(await versionOrOlder(() => chain.getPublishingConvictionVersion()), [10, 5, 0]);
}

/**
 * A contract's version, or `null` for an older build: the Hub names no such
 * contract, or its `version()` call reverts. Any other error, such as a
 * transport fault, says nothing about the build and is thrown.
 */
async function versionOrOlder(read: () => Promise<string>): Promise<string | null> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof HubContractNotFoundError || isRevert(err)) return null;
    throw err;
  }
}

/**
 * Whether a failed call reverted. ethers turns every JSON-RPC error answering
 * an `eth_call` into a `CALL_EXCEPTION`, a rate limit or "header not found"
 * among them, and keeps the provider's own error at `info.error`. A revert
 * carries its data, or a provider message that says it reverted when the
 * provider stripped the data, as a Hub lookup of a missing name can arrive.
 */
function isRevert(err: unknown): boolean {
  if (!ethers.isError(err, 'CALL_EXCEPTION')) return false;
  if (err.data != null) return true;
  const message: unknown = err.info?.error?.message;
  return typeof message === 'string' && /revert/i.test(message);
}

/** Whether `version` is `major.minor.patch` and at least `minimum`; anything else counts as older. */
function versionAtLeast(version: string | null, minimum: readonly [number, number, number]): boolean {
  const parts = typeof version === 'string' ? /^(\d+)\.(\d+)\.(\d+)$/.exec(version) : null;
  if (!parts) return false;
  for (let i = 0; i < 3; i++) {
    const v = Number(parts[i + 1]);
    if (v !== minimum[i]) return v > minimum[i];
  }
  return true;
}
