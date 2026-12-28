// SPDX-License-Identifier: Apache-2.0
import type { MarketplaceChain } from '@origintrail-official/dkg-chain';
import type { Gateway } from './gateway.js';

type Source = Pick<MarketplaceChain, 'getNodeName'>;
type Entry = { value: Promise<string | null>; expires: number };
const byChain = new WeakMap<Source, Map<bigint, Entry>>();

/** Presentation only. No names in the journal, offer signatures or paid-call path. */
export function sellerName(chain: Source, id: bigint): Promise<string | null> {
  if (id <= 0n) return Promise.resolve(null);
  let names = byChain.get(chain);
  if (!names) byChain.set(chain, names = new Map());
  const cached = names.get(id);
  if (cached && cached.expires > Date.now()) return cached.value;
  if (names.size >= 1024 && !cached) {
    for (const [key, entry] of names) {
      if (Number.isFinite(entry.expires)) { names.delete(key); break; }
    }
    if (names.size >= 1024) return Promise.resolve(null);
  }
  const entry: Entry = {
    expires: Infinity,
    value: Promise.resolve().then(async () => {
      try {
        const raw = await chain.getNodeName(id);
        const clean = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/gu, ' ').trim();
        entry.expires = Date.now() + 300_000;
        return Array.from(clean).slice(0, 100).join('').trim() || null;
      } catch {
        entry.expires = Date.now() + 30_000;
        return null;
      }
    }),
  };
  names.set(id, entry);
  return entry.value;
}

async function withNames<T extends { seller: number }>(chain: Source, rows: T[]) {
  return Promise.all(rows.map(async row => ({
    ...row,
    sellerName: Number.isSafeInteger(row.seller) ? await sellerName(chain, BigInt(row.seller)) : null,
  })));
}

export async function activityView(gateway: Gateway, epoch: number, key?: string) {
  const view = await gateway.activity(epoch, key);
  return { ...view, calls: await withNames(gateway.chain, view.calls) };
}

export async function reconciliationView(gateway: Gateway, epoch: number) {
  const view = await gateway.reconciliation(epoch);
  return { ...view, rows: await withNames(gateway.chain, view.rows) };
}
