// The browser wallet the pages connect to use an account its owner holds.
// This build has one only on the fixture node: a sample wallet that owns
// sample accounts and sends its transactions to the fixture node's chain
// (/api/__fixture). On any other node both calls refuse before anything is
// sent, and no wallet provider is touched.
import { MarketplaceError } from './client.js';
import { SAMPLE_OWNER, onFixtureNode } from './fixture-mode.js';
import type { WalletTx } from './pending-types.js';

/** The error code of a page with no browser wallet to use. */
export const NO_WALLET = 'NoBrowserWallet';

const noWallet = () => new MarketplaceError({ status: 0, code: NO_WALLET, message: 'No browser wallet is available on this page', retryable: false });

/** The connected wallet's address: the sample owner, on the fixture node only. */
export function connectWallet(): string {
  if (!onFixtureNode()) throw noWallet();
  return SAMPLE_OWNER;
}

/** One transaction sent from the wallet, once it has landed or been refused. */
export async function sendFromWallet(accountId: string, tx: WalletTx): Promise<{ txHash: string; landed: boolean }> {
  if (!onFixtureNode()) throw noWallet();
  let res: Response;
  try {
    res = await fetch('/api/__fixture', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ walletSend: { accountId, purpose: tx.purpose } }) });
  } catch (err) {
    throw new MarketplaceError({ status: 0, code: 'Offline', message: err instanceof Error ? err.message : String(err), retryable: true });
  }
  const body = await res.json() as { walletSend?: { txHash: string; landed: boolean } | null };
  if (!body.walletSend) throw new MarketplaceError({ status: 409, code: 'NotAccountOwner', message: `NotAccountOwner(${accountId})`, args: [accountId], retryable: false });
  return body.walletSend;
}
