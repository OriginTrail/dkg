import { assertContextGraphIdV1, type Digest32V1, type EvmAddressV1 } from '@origintrail-official/dkg-core';

export type FinalizedMode<Digest extends string = string, Address extends string = string> = { kind: 'off' } | {
  kind: 'vm';
  accessPolicy: 0 | 1;
  contextGraphId: string;
  nameHash: Digest;
  onChainContextGraphId: string;
  assets: readonly {
    assertionRoot: Digest;
    assertionVersion: string;
    authorAddress: Address;
    kaId: string;
  }[];
};

/** Always override the parent environment, including ordinary non-VM launches. */
export function finalizedEnvironment(mode: FinalizedMode) {
  return { DKG_RFC64_GATE2_FINALIZED_VM_CONFIG: JSON.stringify(mode) };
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

export type CheckedFinalizedMode = FinalizedMode<Digest32V1, EvmAddressV1>;
export type CheckedVmMode = Extract<CheckedFinalizedMode, { kind: 'vm' }>;

export function parseFinalizedMode(input: string | undefined): CheckedFinalizedMode {
  if (input === undefined) return { kind: 'off' } as const;
  if (Buffer.byteLength(input) > 1_000_000) throw new TypeError('Oversized finalized runtime mode');
  const parsed = plainRecord(JSON.parse(input), 'finalized runtime mode');
  if (parsed.kind === 'off' && Object.keys(parsed).length === 1) return { kind: 'off' } as const;
  if (parsed.kind !== 'vm') throw new TypeError('Expected an explicit finalized runtime mode');

  const contextGraphId = requiredString(parsed.contextGraphId, 'finalizedVm.contextGraphId');
  assertContextGraphIdV1(contextGraphId);
  const accessPolicy = canonicalAccessPolicy(parsed.accessPolicy, 'finalizedVm.accessPolicy');
  const nameHash = requiredDigest(parsed.nameHash, 'finalizedVm.nameHash');
  const assetsInput = plainArray(parsed.assets, 'finalizedVm.assets');
  if (assetsInput.length === 0) {
    throw new TypeError('finalizedVm.assets must not be empty');
  }
  const assets = assetsInput.map((value, index) => {
    const asset = plainRecord(value, `finalizedVm.assets[${index}]`);
    const assertionVersion = canonicalDecimalWire(
      asset.assertionVersion,
      `finalizedVm.assets[${index}].assertionVersion`,
    );
    if (BigInt(assertionVersion) === 0n) {
      throw new TypeError(`finalizedVm.assets[${index}].assertionVersion must be non-zero`);
    }
    return Object.freeze({
      assertionRoot: requiredDigest(
        asset.assertionRoot,
        `finalizedVm.assets[${index}].assertionRoot`,
      ),
      assertionVersion,
      authorAddress: canonicalEvmAddress(
        asset.authorAddress,
        `finalizedVm.assets[${index}].authorAddress`,
      ),
      kaId: canonicalDecimalWire(asset.kaId, `finalizedVm.assets[${index}].kaId`),
    });
  });
  const onChainContextGraphId = canonicalDecimalWire(
    parsed.onChainContextGraphId,
    'finalizedVm.onChainContextGraphId',
  );
  if (BigInt(onChainContextGraphId) === 0n) {
    throw new TypeError('finalized VM on-chain context graph id must be non-zero');
  }
  return Object.freeze({
    kind: 'vm' as const,
    accessPolicy,
    assets: Object.freeze(assets),
    contextGraphId,
    nameHash,
    onChainContextGraphId,
  });
}

export function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label} must be a plain object`);
  }
  return value as Record<string, unknown>;
}

export function plainArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length > 1_024) {
    throw new TypeError(`${label} must be a bounded Array`);
  }
  return value;
}

export function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new TypeError(`${label} must be a bounded non-empty string`);
  }
  return value;
}

function requiredDigest(value: unknown, label: string): Digest32V1 {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/u.test(value)) {
    throw new TypeError(`${label} must be a canonical digest`);
  }
  return value as Digest32V1;
}

function canonicalDecimalWire(value: unknown, label: string): string {
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/u.test(value)) return value;
  throw new TypeError(`${label} is not a canonical non-negative integer`);
}

function canonicalAccessPolicy(value: unknown, label: string): 0 | 1 {
  if (value === 0 || value === 1) return value;
  throw new TypeError(`${label} must be 0 or 1`);
}

function canonicalEvmAddress(value: unknown, label: string): EvmAddressV1 {
  const address = requiredString(value, label);
  if (!/^0x[0-9a-f]{40}$/u.test(address) || address === `0x${'0'.repeat(40)}`) {
    throw new TypeError(`${label} is not a canonical non-zero EVM address`);
  }
  return address as EvmAddressV1;
}
