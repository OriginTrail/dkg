// SPDX-License-Identifier: Apache-2.0
/**
 * `DKGAgent.getContextGraphOnChainAccess`: a context graph's access policy and owner as the finalized authority index
 * says now, for a caller deciding what the node may do with the graph (the marketplace sells a public graph, or a
 * private one only its own identity owns). Bound to a minimal stub, as the on-chain policy tests bind theirs, so it
 * reads only the snapshot it is given.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import type { ContextGraphAuthoritySnapshot } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/dkg-agent.js';
import { contextGraphNameCommitmentOf } from '../src/context-graph-name-candidate.js';

const OWNER = ethers.getAddress(`0x${'ab'.repeat(20)}`);
const CG = 'cg-sold';

/** Slot 42's snapshot: by default a private graph `OWNER` owns, committed under the name `CG`. */
function snapshotOf(overrides: Partial<ContextGraphAuthoritySnapshot> = {}): ContextGraphAuthoritySnapshot {
  return {
    chainId: '20430',
    governanceContract: `0x${'11'.repeat(20)}`,
    contextGraphId: '42',
    owner: OWNER,
    active: true,
    accessPolicy: 1,
    publishPolicy: 0,
    publishAuthority: OWNER,
    publishAuthorityAccountId: '1',
    participantAgents: [],
    nameHash: contextGraphNameCommitmentOf(CG),
    ownershipEra: '1',
    policyVersion: '1',
    rosterVersion: '1',
    sourceBlockNumber: '100',
    sourceBlockHash: `0x${'33'.repeat(32)}`,
    ...overrides,
  };
}

const fresh = (snapshot = snapshotOf(), ageMs = 0) => ({ kind: 'snapshot', snapshot, served: { source: 'cache', ageMs } });
const stale = (snapshot = snapshotOf()) => ({ kind: 'snapshot', snapshot, served: { source: 'stale-cache', ageMs: 1_000 } });
/** What the read says of the default snapshot, served fresh. */
const OWNED = { accessPolicy: 1, owner: OWNER.toLowerCase() };

/**
 * A host with the finalized index (unless `indexed` is false), whose graph `CG` is registered as 42 (unless the
 * registry read fails, or answers `binding`) and reads as `read`; it knows `wireIds` by their wire ids.
 */
function hostWith(read: unknown, options: { indexed?: boolean; binding?: unknown; bindingFails?: boolean; wireIds?: string[] } = {}) {
  const reads: unknown[][] = [];
  const host = {
    chain: options.indexed === false
      ? {}
      : { contextGraphAuthorityIndexRevisionReader: { readContextGraphAuthorityIndexSnapshots: async () => new Map() } },
    resolveContextGraphRegistrationBinding: async () => {
      if (options.bindingFails) throw new Error('the registry could not be read');
      return options.binding ?? { kind: 'registered', onChainId: 42n, provenance: 'name-hash' };
    },
    readFinalizedContextGraphAuthoritySnapshotV1: async (...args: unknown[]) => {
      reads.push(args);
      return read;
    },
    isWireIdKeyedSubscription: (localId: string) => (options.wireIds ?? []).includes(localId),
    log: { warn: () => undefined },
  };
  return { host, reads };
}

type AccessRead = (
  contextGraphId: string,
  options?: { signal?: AbortSignal; maxAgeMs?: number },
) => Promise<{ accessPolicy: 0 | 1; owner?: string } | undefined>;
const accessOf = (host: object, contextGraphId = CG, options = {}) =>
  (DKGAgent.prototype as unknown as { getContextGraphOnChainAccess: AccessRead }).getContextGraphOnChainAccess.call(host, contextGraphId, options);

describe("a context graph's access and owner as the chain says now", () => {
  it('are those of a fresh projection of the active graph bound to its name, the owner lowercased', async () => {
    const { host, reads } = hostWith(fresh(snapshotOf(), 1_000));
    expect(await accessOf(host)).toEqual(OWNED);
    expect(reads).toHaveLength(1);
    expect(reads[0]![0]).toBe(42n);
    expect(await accessOf(hostWith(fresh(snapshotOf({ accessPolicy: 0 }))).host)).toEqual({ accessPolicy: 0, owner: OWNER.toLowerCase() });
  });

  it.each([
    ['served stale', stale()],
    ['more than a minute old', fresh(snapshotOf(), 61_000)],
    ['whose provenance is not reported', { kind: 'snapshot', snapshot: snapshotOf() }],
  ])('are the access alone of a projection %s: access never changes on chain, an owner may have', async (_, read) => {
    expect(await accessOf(hostWith(read).host)).toEqual({ accessPolicy: 1 });
  });

  it.each([
    ['an inactive graph', fresh(snapshotOf({ active: false }))],
    ['a graph committed under another name', fresh(snapshotOf({ nameHash: contextGraphNameCommitmentOf('cg-other') }))],
    ['a graph the index has no row for', { kind: 'absent' }],
  ])('are unknown for %s', async (_, read) => {
    expect(await accessOf(hostWith(read).host)).toBeUndefined();
  });

  it('are unknown, reading nothing, without the finalized index, for a graph not registered, or one whose registration cannot be read', async () => {
    const unindexed = hostWith(fresh(), { indexed: false });
    expect(await accessOf(unindexed.host)).toBeUndefined();
    const unregistered = hostWith(fresh(), { binding: { kind: 'unavailable', reason: 'finalized-name-absence-unaccepted' } });
    expect(await accessOf(unregistered.host)).toBeUndefined();
    const unread = hostWith(fresh(), { bindingFails: true });
    expect(await accessOf(unread.host)).toBeUndefined();
    expect([...unindexed.reads, ...unregistered.reads, ...unread.reads]).toEqual([]);
  });

  it('bind a graph this node knows by its wire id to the name the chain committed as that id', async () => {
    const wireId = `0x${'cd'.repeat(32)}`;
    const read = fresh(snapshotOf({ nameHash: wireId }));
    expect(await accessOf(hostWith(read, { wireIds: [wireId] }).host, wireId)).toEqual(OWNED);
    expect(await accessOf(hostWith(read).host, wireId)).toBeUndefined();
  });

  it('read a number through its registration: a local graph named 42 bound to slot 7 reads slot 7, a bare slot its own', async () => {
    const named = hostWith(
      fresh(snapshotOf({ contextGraphId: '7', nameHash: contextGraphNameCommitmentOf('42') })),
      { binding: { kind: 'registered', onChainId: 7n, provenance: 'authoritative' } },
    );
    expect(await accessOf(named.host, '42')).toEqual(OWNED);
    expect(named.reads[0]![0]).toBe(7n);
    // Bound to slot 7, the graph must be the one committed under its name: slot 7 holding another is no answer.
    const other = hostWith(
      fresh(snapshotOf({ contextGraphId: '7', nameHash: contextGraphNameCommitmentOf('cg-other') })),
      { binding: { kind: 'registered', onChainId: 7n, provenance: 'authoritative' } },
    );
    expect(await accessOf(other.host, '42')).toBeUndefined();
    const bare = hostWith(fresh(snapshotOf()), { binding: { kind: 'registered', onChainId: 42n, provenance: 'numeric-id' } });
    expect(await accessOf(bare.host, '42')).toEqual(OWNED);
    expect(bare.reads[0]![0]).toBe(42n);
  });

  it('check a local graph named 42 bound to slot 42 against its committed name, as a name and not a bare slot', async () => {
    const bound = { binding: { kind: 'registered', onChainId: 42n, provenance: 'authoritative' } };
    const another = snapshotOf({ nameHash: contextGraphNameCommitmentOf('cg-other') });
    // Slot 42 holds another graph now, as after a chain reset: neither its owner nor its access, served fresh or stale.
    expect(await accessOf(hostWith(fresh(another), bound).host, '42')).toBeUndefined();
    expect(await accessOf(hostWith(stale(another), bound).host, '42')).toBeUndefined();
    // Slot 42 holds the graph committed under "42": its owner and access.
    expect(await accessOf(hostWith(fresh(snapshotOf({ nameHash: contextGraphNameCommitmentOf('42') })), bound).host, '42')).toEqual(OWNED);
  });

  it("take a tighter bound on the owner's age when asked", async () => {
    const { host } = hostWith(fresh(snapshotOf(), 4_000));
    expect(await accessOf(host)).toEqual(OWNED);
    expect(await accessOf(host, CG, { maxAgeMs: 1_000 })).toEqual({ accessPolicy: 1 });
  });
});
