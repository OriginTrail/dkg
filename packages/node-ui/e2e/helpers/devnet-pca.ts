import { expect } from '@playwright/test';
import { devnetApiFetch } from './devnet.js';

/** Publishing Conviction Accounts of node 1, over its API: what a test needs before it uses the screens. */
export interface PcaAccount {
  accountId: string;
  discountBps: number;
  /** What the owner added on top of the locked amount, in wei. */
  topUpBuffer: string;
  topUpBufferTrac: string;
  /** What this epoch's publishes can still draw, in wei. */
  remainingAllowance: string;
}

async function pcaCall<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await devnetApiFetch(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text) as T;
}

export const readPca = (accountId: string) => pcaCall<PcaAccount>(`/api/pca/${accountId}?extended=1`);

/** A PCA this node owns: one an earlier test left, else a new one (one transaction). */
export async function ownedPca(): Promise<string> {
  const { accounts } = await pcaCall<{ accounts: Array<{ accountId: string; relation: string }> }>('/api/pca/mine');
  const owned = accounts.find((a) => a.relation === 'owned' || a.relation === 'both');
  if (owned) return owned.accountId;
  const { identityId } = await pcaCall<{ identityId: string }>('/api/status');
  const { accountId } = await pcaCall<{ accountId: string }>('/api/pca', 'POST', { tokens: '50000', primaryNode: identityId });
  return accountId;
}

const pcaOfWallet = (address: string) => pcaCall<{ accountId: string | null }>(`/api/pca/agent/${address}`).then((a) => a.accountId);

/**
 * Put every publishing wallet of the node on a PCA, whichever of them publishes next: a wallet
 * already on one stays there (it can be on one only), the others join `accountId`.
 * Returns the PCAs in use, and `restore`, which takes the added wallets off again.
 */
export async function coverPublishingWallets(accountId: string): Promise<{ accountIds: string[]; restore: () => Promise<void> }> {
  const { wallets } = await pcaCall<{ wallets: string[] }>('/api/wallets/balances');
  expect(wallets.length, 'the node has publishing wallets').toBeGreaterThan(0);
  const added: string[] = [];
  const restore = async () => {
    for (const wallet of added.splice(0)) await pcaCall(`/api/pca/${accountId}/agent/${wallet}`, 'DELETE');
  };
  try {
    const accountIds = new Set<string>();
    for (const wallet of wallets) {
      const current = await pcaOfWallet(wallet);
      if (!current) {
        await pcaCall(`/api/pca/${accountId}/agent`, 'POST', { agent: wallet });
        added.push(wallet);
      }
      accountIds.add(current ?? accountId);
    }
    return { accountIds: [...accountIds], restore };
  } catch (err) {
    await restore();
    throw err;
  }
}
