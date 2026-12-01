// SPDX-License-Identifier: Apache-2.0
/**
 * `DKGAgent.getContextGraphOnChainOwner`: a context graph's owner as the
 * finalized authority index says now, for a caller deciding what the node may
 * do with the graph (the marketplace sells a private graph only its own
 * identity owns). Bound to a minimal stub, as the on-chain policy tests bind
 * theirs, so it reads only the snapshot it is given.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import type { ContextGraphAuthoritySnapshot } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/dkg-agent.js';
import { contextGraphNameCommitmentOf } from '../src/context-graph-name-candidate.js';

const OWNER = ethers.getAddress(`0x${'ab'.repeat(20)}`);
const CG = 'cg-sold';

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

type OwnerRead = (contextGraphId: string, options?: { signal?: AbortSignal; maxAgeMs?: number }) => Promise<string | undefined>;
const ownerOf = (host: object, contextGraphId = CG, options = {}) =>
  (DKGAgent.prototype as unknown as { getContextGraphOnChainOwner: OwnerRead }).getContextGraphOnChainOwner.call(host, contextGraphId, options);

describe("a context graph's owner as the chain says now", () => {
  it('is the owner of a fresh projection of the active graph bound to its name, lowercased', async () => {
    const { host, reads } = hostWith(fresh(snapshotOf(), 1_000));
    expect(await ownerOf(host)).toBe(OWNER.toLowerCase());
    expect(reads).toHaveLength(1);
    expect(reads[0]![0]).toBe(42n);
  });

  it.each([
    ['a projection served stale', { kind: 'snapshot', snapshot: snapshotOf(), served: { source: 'stale-cache', ageMs: 1_000 } }],
    ['a projection more than a minute old', fresh(snapshotOf(), 61_000)],
    ['a projection whose provenance is not reported', { kind: 'snapshot', snapshot: snapshotOf() }],
    ['an inactive graph', fresh(snapshotOf({ active: false }))],
    ['a graph committed under another name', fresh(snapshotOf({ nameHash: contextGraphNameCommitmentOf('cg-other') }))],
    ['a graph the index has no row for', { kind: 'absent' }],
  ])('is unknown for %s', async (_, read) => {
    expect(await ownerOf(hostWith(read).host)).toBeUndefined();
  });

  it('is unknown, reading nothing, without the finalized index, for a graph not registered, or one whose registration cannot be read', async () => {
    const unindexed = hostWith(fresh(), { indexed: false });
    expect(await ownerOf(unindexed.host)).toBeUndefined();
    const unregistered = hostWith(fresh(), { binding: { kind: 'unavailable', reason: 'finalized-name-absence-unaccepted' } });
    expect(await ownerOf(unregistered.host)).toBeUndefined();
    const unread = hostWith(fresh(), { bindingFails: true });
    expect(await ownerOf(unread.host)).toBeUndefined();
    expect([...unindexed.reads, ...unregistered.reads, ...unread.reads]).toEqual([]);
  });

  it('binds a graph this node knows by its wire id to the name the chain committed as that id', async () => {
    const wireId = `0x${'cd'.repeat(32)}`;
    const read = fresh(snapshotOf({ nameHash: wireId }));
    expect(await ownerOf(hostWith(read, { wireIds: [wireId] }).host, wireId)).toBe(OWNER.toLowerCase());
    expect(await ownerOf(hostWith(read).host, wireId)).toBeUndefined();
  });

  it('reads a number through its registration: a local graph named 42 bound to slot 7 reads slot 7, a bare slot its own', async () => {
    const named = hostWith(
      fresh(snapshotOf({ contextGraphId: '7', nameHash: contextGraphNameCommitmentOf('42') })),
      { binding: { kind: 'registered', onChainId: 7n, provenance: 'authoritative' } },
    );
    expect(await ownerOf(named.host, '42')).toBe(OWNER.toLowerCase());
    expect(named.reads[0]![0]).toBe(7n);
    // Bound to slot 7, the graph must be the one committed under its name: slot 7 holding another is no answer.
    const other = hostWith(
      fresh(snapshotOf({ contextGraphId: '7', nameHash: contextGraphNameCommitmentOf('cg-other') })),
      { binding: { kind: 'registered', onChainId: 7n, provenance: 'authoritative' } },
    );
    expect(await ownerOf(other.host, '42')).toBeUndefined();
    const bare = hostWith(fresh(snapshotOf()), { binding: { kind: 'registered', onChainId: 42n, provenance: 'numeric-id' } });
    expect(await ownerOf(bare.host, '42')).toBe(OWNER.toLowerCase());
    expect(bare.reads[0]![0]).toBe(42n);
  });

  it('checks a local graph named 42 bound to slot 42 against its committed name, as a name and not a bare slot', async () => {
    const bound = { binding: { kind: 'registered', onChainId: 42n, provenance: 'authoritative' } };
    // Slot 42 holds another graph now, as after a chain reset: no owner.
    expect(await ownerOf(hostWith(fresh(snapshotOf({ nameHash: contextGraphNameCommitmentOf('cg-other') })), bound).host, '42')).toBeUndefined();
    // Slot 42 holds the graph committed under "42": its owner.
    expect(await ownerOf(hostWith(fresh(snapshotOf({ nameHash: contextGraphNameCommitmentOf('42') })), bound).host, '42')).toBe(OWNER.toLowerCase());
  });

  it('takes a tighter bound on age when asked', async () => {
    const { host } = hostWith(fresh(snapshotOf(), 4_000));
    expect(await ownerOf(host)).toBe(OWNER.toLowerCase());
    expect(await ownerOf(host, CG, { maxAgeMs: 1_000 })).toBeUndefined();
  });
});
