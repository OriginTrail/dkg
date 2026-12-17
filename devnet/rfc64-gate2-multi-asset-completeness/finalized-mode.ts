import { parseFinalizedVmHarnessConfigV1 } from './finalized-vm-harness-runtime.ts';

export type FinalizedMode = { kind: 'off' } | {
  kind: 'vm';
  accessPolicy: 0 | 1;
  contextGraphId: string;
  nameHash: string;
  onChainContextGraphId: string;
  assets: readonly {
    assertionRoot: string;
    assertionVersion: string;
    authorAddress: string;
    kaId: string;
  }[];
};

/** Always override the parent environment, including ordinary non-VM launches. */
export function finalizedEnvironment(mode: FinalizedMode) {
  return { DKG_RFC64_GATE2_FINALIZED_VM_CONFIG: JSON.stringify(mode) };
}

export function parseFinalizedMode(input: string | undefined) {
  if (input === undefined) return { kind: 'off' } as const;
  if (Buffer.byteLength(input) > 1_000_000) throw new TypeError('Oversized finalized runtime mode');
  const parsed = JSON.parse(input);
  if (parsed?.kind === 'off' && Object.keys(parsed).length === 1) return { kind: 'off' } as const;
  if (parsed?.kind !== 'vm' || !Array.isArray(parsed.assets) || parsed.accessPolicy === undefined) {
    throw new TypeError('Expected an explicit finalized runtime mode');
  }
  return { kind: 'vm', config: parseFinalizedVmHarnessConfigV1(input) } as const;
}

/** Ready reports what actually started. Keep the legacy boolean consistent with the kind. */
export function finalizedReady(kind: FinalizedMode['kind']) {
  return { finalizedRuntimeKind: kind, finalizedVmRuntime: kind === 'vm' };
}

export function assertFinalizedReady(event: Record<string, unknown>, expected: FinalizedMode['kind']) {
  const { finalizedRuntimeKind, finalizedVmRuntime } = finalizedReady(expected);
  if (event.finalizedRuntimeKind !== finalizedRuntimeKind || event.finalizedVmRuntime !== finalizedVmRuntime) {
    throw new Error(`Expected finalized runtime ${expected} in adapter ready event`);
  }
}
