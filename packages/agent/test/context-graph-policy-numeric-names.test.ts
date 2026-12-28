// SPDX-License-Identifier: Apache-2.0
/**
 * A context graph's own id can be all digits, and the on-chain policy caches
 * are keyed by slot id. A local graph named "42" registered as slot 7 must
 * never be answered with slot 42's cached policy. A bare slot id (no local
 * graph by that name), or a row keyed by the slot number it is bound to, is
 * still the slot itself.
 *
 * Each read is bound to a minimal host, as the on-chain policy tests bind
 * theirs, so the assertions stay on which slot answers and what it costs.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import type { ContextGraphAuthoritySnapshot } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/dkg-agent.js';
import { contextGraphNameCommitmentOf } from '../src/context-graph-name-candidate.js';
import {
  IMPORTED_ARTIFACT_AUTH_PURPOSE,
  computeImportedArtifactSelector,
  ImportedArtifactMethods,
  type ImportedArtifactRequest,
} from '../src/imported-artifact.js';
import { prepareAssertionPromote } from '../src/internal/promote/assertion-promote-precommit.js';

/** Records every call's arguments and returns the implementation's result. */
function recorder<A extends unknown[], R>(impl: (...args: A) => R) {
  const calls: A[] = [];
  return Object.assign((...args: A): R => {
    calls.push(args);
    return impl(...args);
  }, { calls });
}

type Policy = { access?: 0 | 1; publish?: 0 | 1 };

/** Slot 42: a public graph anyone may publish to. */
const PUBLIC_OPEN: Policy = { access: 0, publish: 1 };
/** Slot 7: a private graph only its curator may publish to. */
const PRIVATE_CURATED: Policy = { access: 1, publish: 0 };

interface HostOptions {
  /** Cached policies by slot id, the publish bit fresh. */
  cached?: Record<string, Policy>;
  /** Subscription rows by local id. */
  rows?: Record<string, { onChainId?: string; onChainHash?: string; subscribed?: boolean; coreHosted?: boolean }>;
  /** Whether the store holds a local graph by that id; a function to throw. */
  exists?: boolean | (() => never);
  /** The on-chain id a local id's binding names. */
  boundTo?: Record<string, string>;
  /** Current-state chain policies by slot id. */
  chainPolicies?: Record<string, Policy>;
  /** A finalized snapshot per slot id: makes the adapter indexed. */
  snapshots?: Record<string, ContextGraphAuthoritySnapshot>;
}

/** A host for `getContextGraphOnChainPolicy` and the reads that call it. */
function policyHost(options: HostOptions = {}) {
  const accessCache = new Map<string, number>();
  const publishCache = new Map<string, number>();
  const publishCachedAt = new Map<string, number>();
  for (const [slot, policy] of Object.entries(options.cached ?? {})) {
    if (policy.access !== undefined) accessCache.set(slot, policy.access);
    if (policy.publish !== undefined) {
      publishCache.set(slot, policy.publish);
      publishCachedAt.set(slot, Date.now());
    }
  }
  const contextGraphExists = recorder(async (_id: string, _options?: { signal?: AbortSignal }) => {
    if (typeof options.exists === 'function') options.exists();
    return options.exists ?? false;
  });
  const getContextGraphOnChainId = recorder(async (id: string, _options?: unknown) => options.boundTo?.[id] ?? null);
  const chainReads = recorder((_read: string, _id: bigint) => undefined);
  const snapshotReads = recorder((_id: bigint) => undefined);
  const chain = {
    getContextGraphAccessPolicy: async (id: bigint) => {
      chainReads('access', id);
      return options.chainPolicies?.[id.toString()]?.access ?? 0;
    },
    getContextGraphPublishPolicy: async (id: bigint) => {
      chainReads('publish', id);
      return { publishPolicy: options.chainPolicies?.[id.toString()]?.publish ?? 1, publishAuthority: ethers.ZeroAddress };
    },
    ...(options.snapshots === undefined ? {} : {
      contextGraphAuthorityIndexRevisionReader: { readContextGraphAuthorityIndexSnapshots: async () => new Map() },
    }),
  };
  const subscribedContextGraphs = new Map(Object.entries(options.rows ?? {}));
  const host = {
    onChainAccessPolicyCache: accessCache,
    onChainPublishPolicyCache: publishCache,
    onChainPublishPolicyCacheUpdatedAt: publishCachedAt,
    localContextGraphProvenance: { hasLocalCreate: () => false },
    subscribedContextGraphs,
    resolveContextGraphNameHashBindingTarget: (id: string) => {
      const subscription = subscribedContextGraphs.get(id);
      return subscription === undefined ? null : { localId: id, subscription };
    },
    isLocalFirstUnregisteredContextGraph: async () => false,
    isContextGraphRegistered: async () => false,
    readLocalAccessPolicyEnum: async () => undefined,
    contextGraphExists,
    getContextGraphOnChainId,
    readFinalizedContextGraphAuthoritySnapshotV1: async (id: bigint) => {
      snapshotReads(id);
      const snapshot = options.snapshots?.[id.toString()];
      return snapshot === undefined
        ? { kind: 'absent' as const }
        : { kind: 'snapshot' as const, snapshot, served: { source: 'cache', ageMs: 0 } };
    },
    isWireIdKeyedSubscription: () => false,
    chain,
    log: { warn: () => undefined },
    getContextGraphOnChainPolicy: DKGAgent.prototype.getContextGraphOnChainPolicy,
  };
  return { host, contextGraphExists, getContextGraphOnChainId, chainReads, snapshotReads, accessCache };
}

const policyOf = (host: object, contextGraphId: string) =>
  (DKGAgent.prototype as any).getContextGraphOnChainPolicy.call(host, contextGraphId);

const OWNER = ethers.getAddress(`0x${'ab'.repeat(20)}`);

/** A finalized snapshot of `slot`, public and open, committed under `name`. */
function snapshotOf(slot: string, name: string): ContextGraphAuthoritySnapshot {
  return {
    chainId: '20430',
    governanceContract: `0x${'11'.repeat(20)}`,
    contextGraphId: slot,
    owner: OWNER,
    active: true,
    accessPolicy: 0,
    publishPolicy: 1,
    publishAuthority: null,
    publishAuthorityAccountId: '0',
    participantAgents: [],
    nameHash: contextGraphNameCommitmentOf(name),
    ownershipEra: '1',
    policyVersion: '1',
    rosterVersion: '1',
    sourceBlockNumber: '100',
    sourceBlockHash: `0x${'33'.repeat(32)}`,
  } as ContextGraphAuthoritySnapshot;
}

describe('the on-chain policy of a context graph whose id is a number', () => {
  it.each([
    ['42', '7'],
    ['042', '9'],
  ])('is its own slot\'s for a local graph named %s registered as slot %s, never the cached slot of that number', async (name, slot) => {
    // "042" is cached under that spelling by a raw-slot read of slot 42.
    const f = policyHost({
      cached: { [name]: PUBLIC_OPEN, [slot]: PRIVATE_CURATED },
      rows: { [name]: { onChainId: slot } },
    });
    expect(await policyOf(f.host, name)).toEqual({ accessPolicy: 1, publishPolicy: 0 });
  });

  it('is read from the chain for its own slot when that slot is not cached', async () => {
    const f = policyHost({
      cached: { '42': PUBLIC_OPEN },
      rows: { '42': { onChainId: '7' } },
      chainPolicies: { '7': PRIVATE_CURATED },
    });
    expect(await policyOf(f.host, '42')).toEqual({ accessPolicy: 1, publishPolicy: 0 });
    expect(f.chainReads.calls).toEqual([['publish', 7n], ['access', 7n]]);
    expect(f.accessCache.get('7')).toBe(1);
  });

  it('is unknown for a local graph named 42 whose binding cannot be read, never slot 42\'s', async () => {
    const stored = policyHost({ cached: { '42': PUBLIC_OPEN }, exists: true });
    expect(await policyOf(stored.host, '42')).toEqual({});
    // A row with no slot yet (registration pending, or a host-mode row made from an envelope's id).
    const pending = policyHost({ cached: { '42': PUBLIC_OPEN }, rows: { '42': { subscribed: true } } });
    expect(await policyOf(pending.host, '42')).toEqual({});
  });

  it('is unknown when the local existence check fails, never the slot of that number', async () => {
    const f = policyHost({
      cached: { '42': PUBLIC_OPEN },
      exists: () => { throw new Error('store unavailable'); },
    });
    expect(await policyOf(f.host, '42')).toEqual({});
  });

  it('is the slot\'s own for a bare slot id, with no local graph by that name', async () => {
    const f = policyHost({ cached: { '42': PUBLIC_OPEN } });
    expect(await policyOf(f.host, '42')).toEqual({ accessPolicy: 0, publishPolicy: 1 });
    expect(f.chainReads.calls).toEqual([]);
  });

  it('is the slot\'s own for a row keyed by the slot number it is bound to, as a core-hosted row is', async () => {
    // A publisher that addresses slot 42 by its number has its graph hosted under "42", whatever name
    // slot 42 committed: the row is the slot, warm or cold.
    const row = { '42': { onChainId: '42', coreHosted: true } };
    const warm = policyHost({ cached: { '42': PUBLIC_OPEN }, rows: row });
    expect(await policyOf(warm.host, '42')).toEqual({ accessPolicy: 0, publishPolicy: 1 });
    const cold = policyHost({ rows: row, snapshots: { '42': snapshotOf('42', 'cg-hosted') } });
    expect(await policyOf(cold.host, '42')).toEqual({ accessPolicy: 0, publishPolicy: 1 });
    expect(cold.snapshotReads.calls).toEqual([[42n]]);
    expect(cold.contextGraphExists.calls).toEqual([]);
  });

  describe('costs no new lookup', () => {
    it('for a name with any non-digit, which cannot equal a slot id', async () => {
      const f = policyHost({ cached: { 'cg-1': PUBLIC_OPEN } });
      expect(await policyOf(f.host, 'cg-1')).toEqual({ accessPolicy: 0, publishPolicy: 1 });
      expect(f.contextGraphExists.calls).toEqual([]);
      expect(f.getContextGraphOnChainId.calls).toEqual([]);
    });

    it('for a number whose row names its slot', async () => {
      const f = policyHost({ cached: { '7': PRIVATE_CURATED }, rows: { '42': { onChainId: '7' } } });
      expect(await policyOf(f.host, '42')).toEqual({ accessPolicy: 1, publishPolicy: 0 });
      expect(f.contextGraphExists.calls).toEqual([]);
      expect(f.getContextGraphOnChainId.calls).toEqual([]);
    });

    it('for a number with a row and no slot: its binding is read as before, and the store is never asked', async () => {
      const f = policyHost({
        cached: { '7': PRIVATE_CURATED },
        rows: { '42': { onChainHash: contextGraphNameCommitmentOf('42') } },
        boundTo: { '42': '7' },
      });
      expect(await policyOf(f.host, '42')).toEqual({ accessPolicy: 1, publishPolicy: 0 });
      expect(f.contextGraphExists.calls).toEqual([]);
      expect(f.getContextGraphOnChainId.calls.map(([id]) => id)).toEqual(['42']);
    });
  });
});

describe('the StorageACK curation of a slot id', () => {
  type AckRows = Record<string, { onChainId?: string }>;
  function ackHost(rows: AckRows, binding: object = {}) {
    const localPrivate = recorder(async (_id: string) => true);
    const chainRead = recorder(async (id: bigint) => (id === 42n ? 0 : 1));
    const host = {
      onChainAccessPolicyCache: new Map<string, number>(),
      subscribedContextGraphs: new Map(Object.entries(rows)),
      isPrivateContextGraph: localPrivate,
      chain: { getContextGraphAccessPolicy: chainRead },
      log: { warn: () => undefined },
      ...binding,
    };
    return { host, localPrivate, chainRead };
  }
  const curationOf = (host: object, slot: string) =>
    (DKGAgent.prototype as any).resolveCgCurationForAck.call(host, slot);

  it('is read from the chain, not from a private local graph named 42 that is registered as slot 7', async () => {
    const f = ackHost({ '42': { onChainId: '7' } });
    expect(await curationOf(f.host, '42')).toBe(false);
    expect(f.localPrivate.calls).toEqual([]);
    expect(f.chainRead.calls).toEqual([[42n]]);
    expect(f.host.onChainAccessPolicyCache.get('42')).toBe(0);
  });

  /** The reads an agent would answer for a graph named 42 bound to slot 7 only in its own metadata. */
  const boundToSevenInMetadata = {
    getContextGraphOnChainId: async () => '7',
    resolveContextGraphOnChainIdBinding: async () => ({ onChainId: '7', provenance: 'ontology' }),
    provenOnChainIdsFor: () => ['7'],
  };

  it.each<[string, AckRows, object]>([
    ['has no subscription row', {}, {}],
    ['has a row with no slot yet', { '42': {} }, {}],
    ['is bound to slot 7 only in its metadata', {}, boundToSevenInMetadata],
  ])('is read from the chain when a private local graph named 42 %s', async (_case, rows, binding) => {
    const f = ackHost(rows, binding);
    expect(await curationOf(f.host, '42')).toBe(false);
    expect(f.localPrivate.calls).toEqual([]);
    expect(f.chainRead.calls).toEqual([[42n]]);
    expect(f.host.onChainAccessPolicyCache.get('42')).toBe(0);
  });

  it('still takes the local shortcut for a local graph bound to that slot', async () => {
    const f = ackHost({ '42': { onChainId: '42' } });
    expect(await curationOf(f.host, '42')).toBe(true);
    expect(f.chainRead.calls).toEqual([]);
  });
});

describe('a local graph named 42, private and registered as slot 7, while public slot 42 is cached', () => {
  const host = () => policyHost({
    cached: { '42': PUBLIC_OPEN, '7': PRIVATE_CURATED },
    rows: { '42': { onChainId: '7' } },
  }).host;

  it('is not public for host-mode admission of self-signed plaintext', async () => {
    expect(await (DKGAgent.prototype as any).isConfirmedPublicForHostMode.call(host(), '42')).toBe(false);
  });

  it('is promoted with an owner-only access policy', async () => {
    const promoteHost = Object.assign(host(), {
      resolveWorkspaceGossipSigningAgent: async () => undefined,
      buildCuratorAckConfirmer: async () => undefined,
      resolveWorkspaceRecipientsGated: async () => ({ requiresEncryption: true, recipients: [] }),
    });
    const { publisherOptions } = await prepareAssertionPromote(
      promoteHost as unknown as Parameters<typeof prepareAssertionPromote>[0],
      { contextGraphId: '42', publisherPeerId: '12D3KooWNumericName' },
    );
    expect(publisherOptions.accessPolicy).toBe('ownerOnly');
  });

  it('serves no imported artifact to a peer that is not its owner', async () => {
    const owner = ethers.Wallet.createRandom().address;
    const requester = ethers.Wallet.createRandom().address;
    const hash = `keccak256:${'a'.repeat(64)}`;
    const base = {
      version: 1 as const,
      contextGraphId: '42',
      assertionUri: `did:dkg:context-graph:42/assertion/${owner}/imported`,
      kind: 'source' as const,
      hash,
      offset: 0,
      maxBytes: 4,
    };
    const syncRequest = {
      contextGraphId: '42',
      offset: 0,
      limit: 1,
      includeSharedMemory: false,
      targetPeerId: 'peer-local',
      requesterPeerId: 'peer-remote',
      requestId: 'req-1',
      issuedAtMs: Date.now(),
      requesterAgentAddress: requester,
      authPurpose: IMPORTED_ARTIFACT_AUTH_PURPOSE,
      authSelector: computeImportedArtifactSelector(base),
    };
    const request: ImportedArtifactRequest = {
      ...base,
      authB64: Buffer.from(JSON.stringify(syncRequest)).toString('base64'),
    };
    const bytes = Buffer.from('abcdef');
    const agent = Object.assign(host(), {
      peerId: 'peer-local',
      localAgents: new Map(),
      parseSyncRequest: (data: Uint8Array) => JSON.parse(new TextDecoder().decode(data)),
      // The peer passes the sync check, as any peer does for a graph its local metadata calls public.
      authorizeSyncRequest: async () => true,
      getContextGraphAllowedAgents: async () => [],
      getContextGraphParticipantAgentAddresses: async () => [],
      config: {
        importedArtifactByteStore: {
          stat: async () => ({ size: bytes.length }),
          readRange: async (_hash: string, offset: number, length: number) => bytes.subarray(offset, offset + length),
        },
      },
      store: {
        query: async () => ({
          type: 'bindings',
          bindings: [{ fileHash: hash, contentType: 'text/markdown', extractionStatus: 'completed', structuralTripleCount: '3' }],
        }),
      },
    });
    const response = JSON.parse(new TextDecoder().decode(
      await ImportedArtifactMethods.prototype.handleGetImportedArtifact.call(
        agent as unknown as DKGAgent,
        new TextEncoder().encode(JSON.stringify(request)),
        'peer-remote',
      ),
    ));
    expect(response.denied).toBe('denied');
    expect(response.bytesB64).toBeUndefined();
  });
});
