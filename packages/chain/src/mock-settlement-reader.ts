import { SettlementChanged, type SettlementView } from './marketplace.js';

export function mockNonceWord(nonces: Set<bigint> | undefined, word: bigint): bigint {
  let bits = 0n;
  for (const nonce of nonces ?? []) if (nonce >> 8n === word) bits |= 1n << (nonce & 0xffn);
  return bits;
}

export function mockSettlementReader(state: {
  settlementRevision: number;
  budgets: ReadonlyMap<string, readonly { value: bigint }[]>;
  budgetUsed: ReadonlyMap<string, bigint>;
  usedNonces: ReadonlyMap<string, Set<bigint>>;
}, key: (...parts: unknown[]) => string): Required<SettlementView> {
  const revision = state.settlementRevision;
  const check = () => {
    if (revision !== state.settlementRevision) throw new SettlementChanged('Settlement snapshot changed');
  };
  const used = (id: string, i: number) => state.budgetUsed.get(key(id, i)) ?? 0n;
  return {
    async verifyCanonical() { check(); },
    async budgetLeft(id, i) { check(); return (state.budgets.get(key(id))?.[i]?.value ?? 0n) - used(id, i); },
    async budgetUsed(id, i) { check(); return used(id, i); },
    async nonceWord(id, seller, word) { check(); return mockNonceWord(state.usedNonces.get(key(id, seller)), word); },
  };
}
