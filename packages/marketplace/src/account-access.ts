// SPDX-License-Identifier: Apache-2.0

/**
 * Access to Conviction Accounts for the Funding page (OT-RFC-27): what each
 * grant used this epoch and the consents the node signed, beside the account
 * read; the accounts a browser wallet owns; and what that wallet sends to add
 * this node's buyer wallet to one of them.
 *
 * The node never holds an account owner's key, so adding its buyer wallet to
 * an account a browser wallet owns takes three steps: the node prepares the
 * transactions and signs its consent at the account's grant nonce
 * (`prepareWalletGrant`), the owner's wallet sends them, and the node reads
 * the result (`walletAccountsView`). An account whose service spending is off
 * needs it turned on first, in a transaction of its own. A consent is good
 * only at the nonce it was signed at: once the account's grant nonce moves
 * past it, it is stale, and the page prepares again.
 */
import { ethers } from 'ethers';
import { subscriptionIdOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { buyerConsent } from './accounts.js';
import { MarketplaceRefusal, accountStanding, type Buyer } from './buyer.js';
import { consentsView, type Consent, type ConsentSigned } from './consents.js';
import { accountView, accountsView, amount } from './views.js';

/** The account owner's writes a browser wallet sends: `ServiceSubscriptions.setServiceSpending` and `addBuyer`. */
export const OWNER_WRITES = new ethers.Interface([
  'function setServiceSpending(uint256 accountId, bool enabled)',
  'function addBuyer((uint256 accountId, address buyer, uint96 maxCostPerEpoch, uint40 expiresAt, uint64 nonce) t, bytes ownerSignature, bytes buyerSignature)',
]);

/** An account as the account read answers it. */
export type AccountView = Awaited<ReturnType<typeof accountView>>;

/** A grant on an account, with what the grantee's subscription took from the account this epoch. */
export type AccountGrant = AccountView['buyerWallets'][number] & { usedThisEpoch: string; usedThisEpochTrac: string };

/** `GET /accounts`: the accounts, each grant with its use this epoch, and the consents this node signed. */
export interface AccountsAnswer {
  accounts: Array<Omit<AccountView, 'grant' | 'buyerWallets'> & { grant?: AccountGrant; buyerWallets: AccountGrant[] }>;
  accountsPending: boolean;
  accountsError?: string;
  consents: ConsentSigned[];
}

/** One account a browser wallet owns, as this node reads it on chain, with the grant to this node's buyer wallet. */
export interface WalletAccount {
  accountId: string;
  discountBps: number;
  serviceCapable: boolean;
  /** The node could not read whether the account can pay for services; a later read may tell. No refusal then. */
  capabilityUnknown?: boolean;
  /** Why it cannot pay for services, as the contracts refuse it. */
  refusal?: string;
  /** Off: the owner's wallet turns it on first, in a transaction of its own. */
  serviceSpending: boolean;
  baseRemaining: string;
  baseRemainingTrac: string;
  /** The account's grant nonce: a consent signed at another one cannot be added. */
  grantNonce: string;
  /** The grant to this node's buyer wallet; null until the owner adds it. */
  grant: { maxCostPerEpoch: string; maxCostPerEpochTrac: string; expiresAt: number; live: boolean } | null;
}

/** `GET /accounts/of/:owner`. */
export interface WalletAccountsAnswer {
  owner: string;
  accounts: WalletAccount[];
}

/** What the owner's wallet is to add this node's buyer wallet with. */
export interface WalletGrantRequest {
  owner: string;
  maxCostPerEpoch: bigint;
  expiresAt: number;
}

/** One transaction for the owner's wallet to send. */
export interface WalletTx {
  purpose: 'service-spending' | 'add-buyer';
  to: string;
  data: string;
  value: string;
}

/** `POST /accounts/:accountId/wallet-grant`: what the owner's wallet sends, in order, and the consent the grant carries. */
export interface WalletGrantPrepared {
  accountId: string;
  owner: string;
  chainId: number;
  consent: Consent;
  transactions: WalletTx[];
  /** The first epoch a plan can pay from the account, once the grant lands: the next one, whose start the grant outlasts. */
  fromEpoch: number;
}

/** What `grantee`'s subscription of `epoch` took from the account: its cost when the account funded it. */
async function usedFrom(chain: MarketplaceChainAdapter, accountId: bigint, grantee: string, epoch: number): Promise<bigint> {
  const subscription = await chain.getSubscription(subscriptionIdOf(grantee, epoch));
  return subscription && subscription.accountId === accountId ? subscription.cost : 0n;
}

/** The account read (`accountsView`), each grant with what it used this epoch, and the consents this node signed. */
export async function accountsAccessView(buyer: Buyer, waitMs?: number): Promise<AccountsAnswer> {
  const [{ accounts, ...listed }, { epoch }, consents] = await Promise.all([
    accountsView(buyer, waitMs),
    buyer.chain.getEpochTimes(),
    consentsView(buyer.chain, buyer.store.dir, waitMs),
  ]);
  return {
    accounts: await Promise.all(accounts.map(async ({ grant, buyerWallets, ...account }) => {
      const accountId = BigInt(account.accountId);
      const withUse = async (g: AccountView['buyerWallets'][number]): Promise<AccountGrant> =>
        ({ ...g, ...amount('usedThisEpoch', await usedFrom(buyer.chain, accountId, g.buyer, epoch)) });
      const grants = await Promise.all(buyerWallets.map(withUse));
      // The grant to the buyer wallet is one of the account's grants.
      const own = grants.find((g) => g.buyer === grant?.buyer);
      return { ...account, ...(own ? { grant: own } : {}), buyerWallets: grants };
    })),
    ...listed,
    consents,
  };
}

/** The accounts `owner` holds, read on chain whoever it is, each with the grant to this node's buyer wallet. */
export async function walletAccountsView(buyer: Buyer, owner: string): Promise<WalletAccountsAnswer> {
  const chain = buyer.chain;
  const related = await chain.listPublishingConvictionAccountsForWallets([owner]);
  const ids = related.filter((a) => a.relation !== 'agent').map((a) => a.accountId);
  const { now } = await chain.getEpochTimes();
  const accounts = await Promise.all(ids.map(async (accountId): Promise<WalletAccount | null> => {
    const info = await chain.getPublishingConvictionAccountInfo(accountId);
    if (!info) return null;
    const [standing, spending, window, grantNonce, grant] = await Promise.all([
      // As the accounts view: a version the node cannot read leaves the account's standing unknown.
      accountStanding(chain, accountId, info, now).catch((err: unknown) => {
        buyer.log(`could not tell whether account ${accountId} can pay for services: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }),
      chain.getServiceSpending(accountId),
      chain.currentWindowAllowance(accountId),
      chain.grantNonce(accountId),
      chain.getGrant(accountId, buyer.buyerWallet),
    ]);
    const expired = window.expired ? 'AccountExpired' : undefined;
    // An expired account is refused whatever else the node could read.
    const code = standing ? (standing.refusal?.code ?? expired) : expired;
    const unknown = standing === undefined && code === undefined;
    return {
      accountId: accountId.toString(),
      discountBps: info.discountBps,
      serviceCapable: !unknown && code === undefined,
      ...(unknown ? { capabilityUnknown: true } : {}),
      ...(code ? { refusal: code } : {}),
      serviceSpending: spending.enabledAt !== 0 && spending.owner.toLowerCase() === info.owner.toLowerCase(),
      ...amount('baseRemaining', window.baseRemaining),
      grantNonce: grantNonce.toString(),
      grant: grant ? {
        ...amount('maxCostPerEpoch', grant.maxCostPerEpoch),
        expiresAt: grant.expiresAt,
        live: grant.revokedAt === 0 && now < grant.expiresAt && grant.owner.toLowerCase() === info.owner.toLowerCase(),
      } : null,
    };
  }));
  return { owner: ethers.getAddress(owner), accounts: accounts.filter((a): a is WalletAccount => a !== null) };
}

/**
 * What the owner's browser wallet sends to add this node's buyer wallet to `accountId`: service spending turned on
 * first when it is off, then the grant, with this node's consent signed at the account's grant nonce now and kept.
 * Sends nothing. Refused for an account `owner` does not hold, one that cannot pay for services whatever its owner
 * turns on (one past its own expiry among them), and an expiry at or before the next epoch's start, before anything is
 * signed or kept: a plan pays from that epoch on (`fromEpoch`), and the contracts refuse to fund it under a grant that
 * ends by its start (`GrantEndsBeforeSubscription`).
 */
export async function prepareWalletGrant(buyer: Buyer, accountId: bigint, request: WalletGrantRequest): Promise<WalletGrantPrepared> {
  const chain = buyer.chain;
  const info = await chain.getPublishingConvictionAccountInfo(accountId);
  if (!info) throw new MarketplaceRefusal('ERC721NonexistentToken', [String(accountId)]);
  const owner = ethers.getAddress(request.owner);
  if (ethers.getAddress(info.owner) !== owner) throw new MarketplaceRefusal('NotAccountOwner', [String(accountId), info.owner]);
  const [times, contracts, window] = await Promise.all([
    chain.getEpochTimes(), chain.getMarketplaceContracts(), chain.currentWindowAllowance(accountId),
  ]);
  // A version the node cannot read is an error here, not a refusal: nothing is signed or kept.
  const { refusal } = await accountStanding(chain, accountId, info, times.now);
  // Service spending its owner turns on in the first transaction; any other reason no transaction mends.
  if (refusal && refusal.code !== 'ServiceSpendingDisabled') throw new MarketplaceRefusal(refusal.code, refusal.args);
  // Nor an account past its expiry: turning its spending on reverts so, and a grant on it would fund nothing.
  if (window.expired) throw new MarketplaceRefusal('AccountExpired', [String(accountId), String(info.expiresAtEpoch)]);
  // Nor an expiry the next epoch does not start before: no plan could pay from the account under the grant.
  if (request.expiresAt <= times.endsAt) throw new MarketplaceRefusal('InvalidBuyerTerms', ['expiresAt']);
  const consent = await buyerConsent(buyer, accountId, { maxCostPerEpoch: request.maxCostPerEpoch, expiresAt: request.expiresAt });
  const tx = (purpose: WalletTx['purpose'], data: string): WalletTx => ({ purpose, to: contracts.serviceSubscriptions, data, value: '0' });
  const terms = [accountId, consent.terms.buyer, request.maxCostPerEpoch, request.expiresAt, BigInt(consent.terms.nonce)];
  // A party that sends the grant consents by sending it: an owner that is the buyer wallet itself sends no signature.
  const buyerSignature = owner === ethers.getAddress(buyer.buyerWallet) ? '0x' : consent.buyerSignature;
  return {
    accountId: accountId.toString(),
    owner,
    chainId: contracts.chainId,
    consent,
    transactions: [
      ...(refusal ? [tx('service-spending', OWNER_WRITES.encodeFunctionData('setServiceSpending', [accountId, true]))] : []),
      // The owner consents by sending it: its signature is empty.
      tx('add-buyer', OWNER_WRITES.encodeFunctionData('addBuyer', [terms, '0x', buyerSignature])),
    ],
    fromEpoch: times.epoch + 1,
  };
}
