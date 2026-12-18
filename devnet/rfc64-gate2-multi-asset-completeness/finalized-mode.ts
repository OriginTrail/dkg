import { id } from 'ethers';
import { plainRecord, plainArray, requiredString, requiredDigest } from './wire-values.ts';
import { assertNetworkIdV1, assertContextGraphIdV1, assertCanonicalEvmAddress, type Digest32V1, type EvmAddressV1 } from '@origintrail-official/dkg-core';

export const RFC64_GATE2_DEPLOYMENT = Object.freeze({
  networkId: 'otp:20430',
  assertedAtChainId: '20430',
  assertedAtKav10Address: '0x4444444444444444444444444444444444444444',
});

export type FinalizedMode<Digest extends string = string, Address extends string = string> = { kind: 'off'; networkChainId?: string } | {
  kind: 'vm';
  accessPolicy: 0 | 1;
  contextGraphId: string;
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
  const wire = mode.kind === 'vm' ? { ...mode, nameHash: id(mode.contextGraphId) } : mode;
  return { DKG_RFC64_GATE2_FINALIZED_VM_CONFIG: JSON.stringify(wire) };
}

export function expectedNetwork(mode: FinalizedMode) {
  if (mode.kind === 'vm') return RFC64_GATE2_DEPLOYMENT.networkId;
  return mode.networkChainId === 'none' ? null : mode.networkChainId ?? null;
}

/** Ready reports what actually started. Keep the legacy boolean consistent with the kind. */
export function finalizedReady(kind: FinalizedMode['kind']) {
  return kind === 'vm'
    ? { finalizedRuntimeKind: 'vm', finalizedVmRuntime: true, initialChainPoll: 'completed' } as const
    : { finalizedRuntimeKind: 'off', finalizedVmRuntime: false, initialChainPoll: 'off' } as const;
}

export function assertFinalizedReady(event: Record<string, unknown>, expected: FinalizedMode['kind']) {
  if (Object.entries(finalizedReady(expected)).some(([key, value]) => event[key] !== value)) {
    throw new Error(`Expected finalized runtime ${expected} in adapter ready event`);
  }
}

export type CheckedVmMode = Extract<FinalizedMode<Digest32V1, EvmAddressV1>, { kind: 'vm' }> & { nameHash: Digest32V1 };
export type CheckedFinalizedMode = Extract<FinalizedMode, { kind: 'off' }> | CheckedVmMode;

export function decodeLaunch(role: string | undefined, input: string | undefined, legacyNetwork?: string) {
  const mode = parseFinalizedMode(input);
  if (mode.kind === 'vm' && role !== 'receiver') throw new Error('finalized VM harness runtime is receiver-only');
  if (legacyNetwork === undefined) return mode;
  assertNetworkIdV1(legacyNetwork);
  if (mode.kind === 'vm') {
    if (legacyNetwork !== RFC64_GATE2_DEPLOYMENT.networkId) throw new Error('VM network differs from its deployment');
    return mode;
  }
  if (mode.networkChainId !== undefined && mode.networkChainId !== legacyNetwork) throw new Error('Conflicting mock networks');
  return { kind: 'off' as const, networkChainId: legacyNetwork };
}

export function parseFinalizedMode(input: string | undefined): CheckedFinalizedMode {
  if (input === undefined) return { kind: 'off' } as const;
  if (Buffer.byteLength(input) > 1_000_000) throw new TypeError('Oversized finalized runtime mode');
  const wire = plainRecord(JSON.parse(input), 'finalized runtime mode');
  // The v1 adapter accepted untagged, single-asset receivers and defaulted
  // their policy to public. Keep tagged inputs strict.
  const parsed = wire.kind !== undefined ? wire : {
    ...wire, kind: 'vm',
    accessPolicy: wire.accessPolicy === undefined ? 0 : wire.accessPolicy,
    assets: wire.assets === undefined ? [wire] : wire.assets,
  };
  if (parsed.kind === 'off' && Object.keys(parsed).every(key => key === 'kind' || key === 'networkChainId')) {
    if (parsed.networkChainId === undefined) return { kind: 'off' };
    const networkChainId = requiredString(parsed.networkChainId, 'networkChainId');
    assertNetworkIdV1(networkChainId);
    return { kind: 'off', networkChainId };
  }
  if ('networkChainId' in parsed) throw new TypeError('VM network is pinned by the deployment');
  if (parsed.kind !== 'vm') throw new TypeError('Expected an explicit finalized runtime mode');

  const contextGraphId = requiredString(parsed.contextGraphId, 'finalizedVm.contextGraphId');
  assertContextGraphIdV1(contextGraphId);
  const accessPolicy = canonicalAccessPolicy(parsed.accessPolicy, 'finalizedVm.accessPolicy');
  const nameHash = requiredDigest(parsed.nameHash, 'finalizedVm.nameHash');
  if (id(contextGraphId) !== nameHash) throw new TypeError('nameHash does not commit to contextGraphId');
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

function canonicalDecimalWire(value: unknown, label: string): string {
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/u.test(value)) return value;
  throw new TypeError(`${label} is not a canonical non-negative integer`);
}

function canonicalAccessPolicy(value: unknown, label: string): 0 | 1 {
  if (value === 0 || value === 1) return value;
  throw new TypeError(`${label} must be 0 or 1`);
}

function canonicalEvmAddress(value: unknown, label: string): EvmAddressV1 {
  assertCanonicalEvmAddress(value, label);
  return value;
}
