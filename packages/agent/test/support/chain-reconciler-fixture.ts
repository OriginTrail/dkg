import type { ChainReconcilerDeps, OrdinalRecoveryTarget } from '../../src/chain-reconciler.js';

/** Dependencies of a pass that finds an empty graph and reconciles whatever it is asked to, unless overridden. */
export function makeDeps(overrides: Partial<ChainReconcilerDeps> = {}): {
  deps: ChainReconcilerDeps;
  persisted: Array<{ cg: string; watermark: number }>;
  attempted: number[];
} {
  const persisted: Array<{ cg: string; watermark: number }> = [];
  const attempted: number[] = [];
  const deps: ChainReconcilerDeps = {
    getKCCount: async () => 0,
    getHeadBlock: async () => undefined,
    reconcileOrdinal: async (_cg, _onchain, ordinal) => {
      attempted.push(ordinal);
      return { status: 'reconciled', blockNumber: 0 };
    },
    persistWatermark: (cg, watermark) => persisted.push({ cg, watermark }),
    confirmationDepth: 0,
    log: () => undefined,
    ...overrides,
  };
  return { deps, persisted, attempted };
}

/** A missing asset at `ordinal`, as a pass hands it to the executor. */
export function recoveryTarget(
  ordinal: number,
  overrides: Partial<OrdinalRecoveryTarget> = {},
): OrdinalRecoveryTarget {
  return {
    ordinal,
    ual: `did:dkg:base:84532/0x0000000000000000000000000000000000000001/${ordinal}`,
    merkleRoot: `0x${ordinal.toString(16).padStart(64, '0')}`,
    kaId: String(ordinal),
    reason: 'no-swm',
    ...overrides,
  };
}
