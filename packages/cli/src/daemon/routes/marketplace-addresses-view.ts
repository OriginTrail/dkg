// SPDX-License-Identifier: Apache-2.0
//
// The wallet addresses in the marketplace's answers are for the node operator,
// as those of the wallet routes are (wallet-addresses-view.ts). Any other
// caller gets the same answer with the amounts and without the addresses,
// marked `addressesRedacted`. The addresses of the chain's contracts stay.

import { canAdministerNode, type AllowedHttpAuthentication } from '../../auth.js';

type Addressed = { address: string | null };

/** An answer under /api/marketplace that names wallets, with what of it does. */
interface WalletAnswer {
  buyerWallet?: string | Addressed | null;
  accounts?: ReadonlyArray<{ grant?: object; buyerWallets?: readonly object[]; publisherWallets?: readonly string[] }>;
  /** The consents the buyer wallet signed; each names the wallet. */
  consents?: readonly object[];
  operational?: { wallets: readonly Addressed[] };
  wallets?: readonly Addressed[];
}

const withoutAddress = <W extends Addressed>(wallet: W) => ({ ...wallet, address: null });

export function marketplaceWalletView<V extends object>(authentication: AllowedHttpAuthentication, answer: V): object {
  if (canAdministerNode(authentication)) return answer;
  const { buyerWallet, accounts, consents, operational, wallets } = answer as WalletAnswer;
  return {
    ...answer,
    ...(buyerWallet === undefined ? {} : { buyerWallet: typeof buyerWallet === 'object' && buyerWallet ? withoutAddress(buyerWallet) : null }),
    ...(accounts ? {
      accounts: accounts.map((account) => ({
        ...account, ...(account.grant ? { grant: { ...account.grant, buyer: null } } : {}), buyerWallets: [], publisherWallets: [],
      })),
    } : {}),
    ...(consents ? { consents: [] } : {}),
    ...(operational ? { operational: { ...operational, wallets: operational.wallets.map(withoutAddress) } } : {}),
    ...(wallets ? { wallets: wallets.map(withoutAddress) } : {}),
    addressesRedacted: true,
  };
}
