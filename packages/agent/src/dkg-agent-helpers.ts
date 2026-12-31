// SPDX-License-Identifier: Apache-2.0

/**
 * Stateless free helpers extracted from `dkg-agent.ts` as part of a
 * mechanical file-size reduction. None of these touch a `DKGAgent`
 * instance — every function is pure (or pure-with-ethers), takes its
 * inputs explicitly, and is safely callable from any caller. Behaviour
 * is unchanged.
 *
 * Topical buckets, in declaration order:
 *  - Publish-payload normalisation.
 *  - Agent-DID and join-delegation scope normalisation.
 *  - Sync-phase normalisation.
 *  - ChainAdapter publisher-address discovery (probes the various
 *    optional adapter surfaces and returns the first valid address).
 *  - Triple-store config defaults (large-literal storage, public SWM
 *    snapshot store).
 */

import { ethers } from 'ethers';
import { join } from 'node:path';
import {
  FileWorkspacePublicSnapshotStore,
  snapshotReferenceCheck,
  type SharedMemoryPublicSnapshotStorageConfig,
  type WorkspacePublicSnapshotStore,
} from '@origintrail-official/dkg-publisher';
import type {
  Quad,
  TripleStoreConfig,
  TripleStore,
  LargeLiteralStorageConfig,
} from '@origintrail-official/dkg-storage';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { SyncPhase } from './sync/auth/request-build.js';
import { CIPHERTEXT_CHUNK_SIZE_BYTES } from './dkg-agent-constants.js';
import { InvalidContentError, type PublishAsyncQuadEnvelope } from './dkg-agent-types.js';
export { normalizeAgentDid } from '@origintrail-official/dkg-core';

// ── Publish-payload normalisation ─────────────────────────────────────

export function normalizePublishContextGraphId(input: string): string {
  const value = String(input).trim().replace(/^<(.+)>$/, '$1');
  const prefix = 'did:dkg:context-graph:';
  if (!value.startsWith(prefix)) return value;
  const rest = value.slice(prefix.length);
  const slash = rest.indexOf('/');
  return slash >= 0 ? rest.slice(0, slash) : rest;
}

export function isPublishAsyncQuadEnvelope(input: unknown): input is PublishAsyncQuadEnvelope {
  return !!input
    && typeof input === 'object'
    && !Array.isArray(input)
    && ('publicQuads' in input || 'privateQuads' in input);
}

export function assertQuadArray(value: unknown, fieldName: string): Quad[] {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    throw new InvalidContentError(`${fieldName} must be an array of RDF quads`);
  }
  for (const quad of value) {
    if (
      !quad
      || typeof quad.subject !== 'string'
      || typeof quad.predicate !== 'string'
      || typeof quad.object !== 'string'
    ) {
      throw new InvalidContentError(`${fieldName} must contain RDF quads with subject, predicate, and object strings`);
    }
  }
  return value.map((quad) => ({ ...quad, graph: quad.graph ?? '' })) as Quad[];
}

// ── DID + delegation-scope normalisation ──────────────────────────────

/**
 * Scope string for join-request delegations. Authorises the named node
 * to sync the CG on the named DKG deployment.
 *
 * The `deploymentId` (e.g. `evm:84532:hub=0x...`) namespaces the scope
 * to a SPECIFIC deployment, not just a chain — every Hardhat instance
 * shares `evm:31337`, and a single chain can host multiple independent
 * DKG deployments with different Hub contracts. Without deployment-id
 * binding, a delegation signed against testnet's CG "X" could be
 * replayed against a devnet's CG "X" with the same delegatee
 * identifiers. See `ChainAdapter.deploymentId`.
 *
 * Fails closed if `deploymentId` is empty/undefined. `ChainAdapter` is
 * a TypeScript-only interface, so a JS / cast / custom adapter can omit
 * the field at runtime; without this guard we'd silently sign and
 * verify against `sync:deployment=undefined:<cgId>`, dropping the
 * cross-deployment replay protection this scope is meant to add.
 * PR #448 review (round 4): make misconfigured adapters fail loudly
 * instead of minting broad delegations.
 */
export function joinDelegationScope(deploymentId: string | undefined, contextGraphId: string): string {
  if (!deploymentId || typeof deploymentId !== 'string' || deploymentId.trim().length === 0) {
    throw new Error(
      'Cannot derive join-delegation scope: chain adapter did not advertise a deploymentId. '
      + 'Every adapter (EVM, mock, custom) must implement `get deploymentId(): string` so '
      + 'delegations can\'t be cross-deployment replayed. Update the adapter or wrap it.',
    );
  }
  return `sync:deployment=${deploymentId}:${contextGraphId}`;
}

// ── Sync-phase normalisation ──────────────────────────────────────────

export function normalizeSyncPhase(value: unknown): SyncPhase {
  if (value === 'meta' || value === 'snapshot' || value === 'catalog') return value;
  return 'data';
}

// ── ChainAdapter publisher-address discovery ──────────────────────────

export function normalizeAdapterPublisherAddress(value: unknown): string | undefined {
  if (typeof value !== 'string' || !ethers.isAddress(value)) return undefined;
  const address = ethers.getAddress(value);
  return address === ethers.ZeroAddress ? undefined : address;
}

export function recoverCompactSigner(message: Uint8Array, compact: { r: Uint8Array; vs: Uint8Array }): string {
  const signature = ethers.Signature.from({
    r: ethers.hexlify(compact.r),
    yParityAndS: ethers.hexlify(compact.vs),
  }).serialized;
  return ethers.verifyMessage(message, signature);
}

/**
 * An adapter's local operational key, if it exposes one: none without a
 * `getOperationalPrivateKey`, or when that throws (an adapter that signs
 * through an external signer has no key to expose) or returns no key.
 */
export function adapterOperationalPrivateKey(chain: ChainAdapter): string | undefined {
  const operationalKeyGetter = (chain as unknown as { getOperationalPrivateKey?: () => unknown })
    .getOperationalPrivateKey;
  if (typeof operationalKeyGetter !== 'function') return undefined;
  try {
    const privateKey = operationalKeyGetter.call(chain);
    return typeof privateKey === 'string' && privateKey.length > 0 ? privateKey : undefined;
  } catch {
    return undefined;
  }
}

/** The address of an adapter's local operational key, if it exposes a valid one. */
export function adapterOperationalPrivateKeyAddress(chain: ChainAdapter): string | undefined {
  return privateKeyAddress(adapterOperationalPrivateKey(chain));
}

export function adapterHasOperationalPrivateKey(chain: ChainAdapter): boolean {
  return adapterOperationalPrivateKeyAddress(chain) !== undefined;
}

export async function adapterGenericSignMessageMatchesAddress(
  chain: ChainAdapter,
  expectedAddress: string,
): Promise<boolean> {
  if (chain.chainId === 'none' || typeof chain.signMessage !== 'function') return false;
  const normalized = normalizeAdapterPublisherAddress(expectedAddress);
  if (!normalized) return false;

  try {
    const challenge = ethers.getBytes(ethers.id(`dkg-agent:chain-signer-probe:${normalized.toLowerCase()}`));
    const compact = await chain.signMessage(challenge);
    const recovered = normalizeAdapterPublisherAddress(recoverCompactSigner(challenge, compact));
    return recovered?.toLowerCase() === normalized.toLowerCase();
  } catch {
    return false;
  }
}

export async function adapterAdvertisesPublisherSigner(chain: ChainAdapter): Promise<boolean> {
  const hasReservingOrMultiAddressProbe = typeof chain.getAuthorizedPublisherAddress === 'function' ||
    typeof (chain as unknown as { getSignerAddresses?: unknown }).getSignerAddresses === 'function';
  const hasSingleAddressProbe = typeof (chain as unknown as { getSignerAddress?: unknown }).getSignerAddress === 'function' ||
    Boolean(normalizeAdapterPublisherAddress((chain as unknown as { signerAddress?: unknown }).signerAddress));
  const hasAnyAddressProbe = hasReservingOrMultiAddressProbe || hasSingleAddressProbe;

  if (typeof chain.signMessageAs === 'function') return hasAnyAddressProbe;
  if (adapterHasOperationalPrivateKey(chain)) return true;
  if (typeof chain.signMessage !== 'function') return false;

  const advertisedAddress = await inferAdapterPublisherAddress(chain, undefined, {
    includeReservingPublisherProbe: false,
    includeGenericSignMessageProbe: false,
  });
  if (!advertisedAddress) return false;
  return adapterGenericSignMessageMatchesAddress(chain, advertisedAddress);
}

export function privateKeyAddress(privateKey: string | undefined): string | undefined {
  if (!privateKey) return undefined;
  try {
    return normalizeAdapterPublisherAddress(new ethers.Wallet(privateKey).address);
  } catch {
    return undefined;
  }
}

export async function inferAdapterPublisherAddress(
  chain: ChainAdapter,
  contextGraphId?: bigint,
  options?: {
    includeReservingPublisherProbe?: boolean;
    includeGenericSignMessageProbe?: boolean;
  },
): Promise<string | undefined> {
  if (
    options?.includeReservingPublisherProbe !== false &&
    contextGraphId !== undefined &&
    typeof chain.getAuthorizedPublisherAddress === 'function'
  ) {
    try {
      const address = normalizeAdapterPublisherAddress(
        await chain.getAuthorizedPublisherAddress(contextGraphId),
      );
      if (address) return address;
    } catch {
      // Best-effort probe; the publisher resolver retries on later publish/update attempts.
    }
  }

  const signerAddressGetter = (chain as unknown as { getSignerAddress?: () => unknown }).getSignerAddress;
  if (typeof signerAddressGetter === 'function') {
    try {
      const address = normalizeAdapterPublisherAddress(
        await Promise.resolve(signerAddressGetter.call(chain)),
      );
      if (address) return address;
    } catch {
      // Best-effort probe; fall through to broader adapter surfaces.
    }
  }

  const signerAddresses = (chain as unknown as { getSignerAddresses?: () => unknown }).getSignerAddresses;
  if (typeof signerAddresses === 'function') {
    try {
      const advertised = await Promise.resolve(signerAddresses.call(chain));
      if (Array.isArray(advertised)) {
        for (const value of advertised) {
          const address = normalizeAdapterPublisherAddress(value);
          if (address) return address;
        }
      }
    } catch {
      // Best-effort probe; the publisher resolver retries on later publish/update attempts.
    }
  }

  const signerAddress = normalizeAdapterPublisherAddress(
    (chain as unknown as { signerAddress?: unknown }).signerAddress,
  );
  if (signerAddress) return signerAddress;

  const adapterOperationalAddress = adapterOperationalPrivateKeyAddress(chain);
  if (adapterOperationalAddress) return adapterOperationalAddress;

  if (options?.includeGenericSignMessageProbe === false) return undefined;
  if (chain.chainId === 'none' || typeof chain.signMessage !== 'function') return undefined;

  try {
    const challenge = ethers.getBytes(ethers.id('dkg-agent:publisher-address-probe'));
    const compact = await chain.signMessage(challenge);
    return normalizeAdapterPublisherAddress(recoverCompactSigner(challenge, compact));
  } catch {
    return undefined;
  }
}

// ── Triple-store config defaults ──────────────────────────────────────

export function defaultLargeLiteralStorage(
  dataDir: string,
  config: LargeLiteralStorageConfig | undefined,
): LargeLiteralStorageConfig {
  return {
    enabled: config?.enabled ?? true,
    thresholdBytes: config?.thresholdBytes,
    directory: config?.directory ?? join(dataDir, 'literal-blobs'),
  };
}

export function createPublicSnapshotStore(
  dataDir: string | undefined,
  config: SharedMemoryPublicSnapshotStorageConfig | undefined,
  store?: TripleStore,
): WorkspacePublicSnapshotStore | undefined {
  if (!dataDir || config?.enabled === false) return undefined;
  return new FileWorkspacePublicSnapshotStore(
    config?.directory ?? join(dataDir, 'swm-public-snapshots'),
    undefined,
    { gc: config?.gc, isSnapshotReferenced: store ? snapshotReferenceCheck(store) : undefined },
  );
}

export function applyDefaultLargeLiteralStorage(
  storeConfig: TripleStoreConfig,
  dataDir: string | undefined,
  config: LargeLiteralStorageConfig | undefined,
): TripleStoreConfig {
  if (storeConfig.largeLiteralStorage || !dataDir || !isLocalOxigraphConfig(storeConfig)) {
    return storeConfig;
  }

  return {
    ...storeConfig,
    largeLiteralStorage: defaultLargeLiteralStorage(dataDir, config),
  };
}

export function isLocalOxigraphConfig(storeConfig: TripleStoreConfig): boolean {
  return storeConfig.backend === 'oxigraph'
    || storeConfig.backend === 'oxigraph-worker'
    || storeConfig.backend === 'oxigraph-persistent';
}

// ── Ciphertext chunking (OT-RFC-38 LU-11) ─────────────────────────────

/**
 * OT-RFC-38 LU-11. Split a single plaintext buffer into the
 * fixed-size pieces the chunked AEAD path expects. Empty input is
 * rejected — the publisher computes `merkleRoot` from non-empty
 * `kaCount` quads, so an empty plaintext upstream is always a bug.
 */
export function sliceIntoCiphertextChunks(plaintext: Uint8Array): Uint8Array[] {
  if (plaintext.length === 0) {
    throw new Error('LU-11: sliceIntoCiphertextChunks rejects empty plaintext');
  }
  const chunks: Uint8Array[] = [];
  for (let off = 0; off < plaintext.length; off += CIPHERTEXT_CHUNK_SIZE_BYTES) {
    chunks.push(plaintext.subarray(off, Math.min(off + CIPHERTEXT_CHUNK_SIZE_BYTES, plaintext.length)));
  }
  return chunks;
}

export function readNonNegativeNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : fallback;
}

export function readPositiveSafeIntegerEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function readNonNegativeIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

/** The key `localAgents` holds this wallet under, or undefined when it is not a local agent. */
export function localAgentKeyOf(localAgents: ReadonlyMap<string, unknown>, wallet: string): string | undefined {
  const wanted = wallet.toLowerCase();
  if (localAgents.has(wanted)) return wanted;
  for (const address of localAgents.keys()) {
    if (address.toLowerCase() === wanted) return address;
  }
  return undefined;
}
