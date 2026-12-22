import { SettlementChanged, type ServiceBudget, type SettlementView } from './marketplace.js';

function mockNonceWord(nonces: Set<bigint> | undefined, word: bigint): bigint {
  let bits = 0n;
  for (const nonce of nonces ?? []) if (nonce >> 8n === word) bits |= 1n << (nonce & 0xffn);
  return bits;
}

export class MockSettlement {
  private revision = 0;
  private readonly funding = new Map<string, ServiceBudget[]>();
  private readonly spent = new Map<string, bigint>();
  private readonly nonces = new Map<string, Set<bigint>>();

  constructor(private readonly key: (...parts: unknown[]) => string) {}

  budgets(id: string) {
    return this.funding.get(this.key(id))?.map(b => ({ ...b })) ?? [];
  }

  fund(id: string, budgets: readonly ServiceBudget[]) {
    this.funding.set(this.key(id), budgets.map(b => ({ ...b })));
    this.revision++;
  }

  used(budgetKey: string) { return this.spent.get(budgetKey) ?? 0n; }
  hasNonce(nonceKey: string, nonce: bigint) { return this.nonces.get(nonceKey)?.has(nonce) === true; }

  land(nonces: Map<string, Set<bigint>>, used: Map<string, bigint>) {
    for (const [key, batch] of nonces) {
      const stored = this.nonces.get(key) ?? new Set<bigint>();
      for (const nonce of batch) stored.add(nonce);
      this.nonces.set(key, stored);
    }
    for (const [key, value] of used) this.spent.set(key, value);
    this.revision++;
  }

  budgetUsed(id: string, i: number) { return this.used(this.key(id, i)); }
  budgetLeft(id: string, i: number) {
    const budget = this.funding.get(this.key(id))?.[i];
    return budget ? budget.value - this.budgetUsed(id, i) : 0n;
  }
  nonceWord(id: string, seller: bigint, word: bigint) {
    return mockNonceWord(this.nonces.get(this.key(id, seller)), word);
  }

  snapshot(): Required<SettlementView> {
    const revision = this.revision;
    const check = () => {
      if (revision !== this.revision) throw new SettlementChanged('Settlement snapshot changed');
    };
    return {
      verifyCanonical: async () => check(),
      budgetLeft: async (...args) => { check(); return this.budgetLeft(...args); },
      budgetUsed: async (...args) => { check(); return this.budgetUsed(...args); },
      nonceWord: async (...args) => { check(); return this.nonceWord(...args); },
    };
  }
}
