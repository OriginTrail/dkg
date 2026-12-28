// SPDX-License-Identifier: Apache-2.0
/**
 * One finalized authority read, shared by the on-chain policy read and the
 * access read: the snapshot of the slot a graph is registered as, active and
 * bound to the identity its caller reads it by.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { createOperationContext } from '@origintrail-official/dkg-core';
import type { ContextGraphAuthoritySnapshot } from '@origintrail-official/dkg-chain';
import { BoundedOperationTimeoutError } from '../src/bounded-operation.js';
import {
  finalizedPublishPolicyIsFreshV1,
  readBoundFinalizedContextGraphAuthorityV1,
  type BoundFinalizedContextGraphAuthorityRead,
} from '../src/context-graph-finalized-authority.js';
import { contextGraphNameCommitmentOf } from '../src/context-graph-name-candidate.js';

const OWNER = ethers.getAddress(`0x${'ab'.repeat(20)}`);
/** The parsed snapshot spells every address in lower case. */
const PARSED_OWNER = OWNER.toLowerCase();

/** Slot 42, active, private and curated, committed under `name`. */
function snapshotOf(name: string, overrides: Partial<ContextGraphAuthoritySnapshot> = {}): ContextGraphAuthoritySnapshot {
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
    nameHash: contextGraphNameCommitmentOf(name),
    ownershipEra: '1',
    policyVersion: '1',
    rosterVersion: '1',
    sourceBlockNumber: '100',
    sourceBlockHash: `0x${'33'.repeat(32)}`,
    ...overrides,
  };
}

const SERVED = { source: 'cache' as const, ageMs: 5 };

/** Reads `answer` (or throws it) for any slot, keeping each read's arguments and each warning. */
function readerOf(answer: unknown | Error) {
  const reads: Array<[bigint, { label: string }]> = [];
  const warnings: string[] = [];
  const dependencies = {
    readSnapshot: async (id: bigint, options: { label: string }) => {
      reads.push([id, options]);
      if (answer instanceof Error) throw answer;
      return answer as never;
    },
    isWireIdKeyedSubscription: () => false,
    warn: (_ctx: unknown, message: string) => { warnings.push(message); },
  };
  return { dependencies, reads, warnings };
}

const read = (
  dependencies: Parameters<typeof readBoundFinalizedContextGraphAuthorityV1>[0],
  request: Partial<BoundFinalizedContextGraphAuthorityRead> = {},
) => readBoundFinalizedContextGraphAuthorityV1(dependencies, {
  reader: 'getContextGraphOnChainAccess',
  contextGraphId: 'cg-sold',
  onChainId: '42',
  numericId: 42n,
  namedBy: 'name',
  ...request,
}, createOperationContext('resolve'));

describe('one finalized authority read', () => {
  it('takes both policies and the owner of an active snapshot committed under its name, with how it was served', async () => {
    const { dependencies, reads, warnings } = readerOf({ kind: 'snapshot', snapshot: snapshotOf('cg-sold'), served: SERVED });
    expect(await read(dependencies)).toEqual({
      kind: 'policies',
      accessPolicy: 1,
      publishPolicy: 0,
      owner: PARSED_OWNER,
      nameHash: contextGraphNameCommitmentOf('cg-sold'),
      served: SERVED,
    });
    expect(reads).toEqual([[42n, { label: 'getContextGraphOnChainAccess finalized(42)' }]]);
    expect(warnings).toEqual([]);
  });

  it('checks a name spelled as its slot number against the committed one, and never a bare slot', async () => {
    const answer = { kind: 'snapshot', snapshot: snapshotOf('cg-other'), served: SERVED };
    const named = readerOf(answer);
    expect(await read(named.dependencies, { contextGraphId: '42', namedBy: 'name' })).toEqual({ kind: 'unknown' });
    expect(named.warnings).toEqual([
      'getContextGraphOnChainAccess: finalized authority snapshot for 42 commits '
      + `name-hash ${contextGraphNameCommitmentOf('cg-other')} that does not match Context Graph "42" — `
      + 'local mapping is STALE; treating as UNKNOWN (fail-closed)',
    ]);
    const bare = readerOf(answer);
    expect(await read(bare.dependencies, { contextGraphId: '42', namedBy: 'slot' })).toMatchObject({ kind: 'policies', owner: PARSED_OWNER });
    expect(bare.warnings).toEqual([]);
  });

  it('passes a read with no snapshot through as it came, and is unsupported with no snapshot reader', async () => {
    const absent = { kind: 'absent', served: SERVED };
    expect(await read(readerOf(absent).dependencies)).toBe(absent);
    expect(await read({ ...readerOf(absent).dependencies, readSnapshot: undefined })).toEqual({ kind: 'unsupported' });
  });

  it.each([
    ['a read that times out', new BoundedOperationTimeoutError('read', 5), { kind: 'unavailable' }, 'getContextGraphOnChainPolicy: finalized authority read for 42 timed out'],
    ['a read that fails', new Error('rpc down'), { kind: 'unavailable' }, 'getContextGraphOnChainPolicy: finalized authority read for 42 failed'],
    ['an invalid snapshot', { kind: 'snapshot', snapshot: snapshotOf('cg-sold', { contextGraphId: '7' }) }, { kind: 'unknown' }, 'getContextGraphOnChainPolicy: finalized authority snapshot for 42 is invalid'],
    ['an inactive graph', { kind: 'snapshot', snapshot: snapshotOf('cg-sold', { active: false }) }, { kind: 'unknown' }, 'getContextGraphOnChainPolicy: finalized authority snapshot for 42 is inactive'],
  ])('fails closed on %s, warning in the name of its reader', async (_, answer, outcome, warning) => {
    const { dependencies, warnings } = readerOf(answer);
    expect(await read(dependencies, { reader: 'getContextGraphOnChainPolicy' })).toEqual(outcome);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(warning);
  });
});

describe('a finalized publish bit or owner', () => {
  it.each([
    ['served fresh within the bound', { source: 'cache', ageMs: 1_000 }, true],
    ['at the bound exactly', { source: 'cache', ageMs: 60_000 }, true],
    ['older than the bound', { source: 'cache', ageMs: 60_001 }, false],
    ['served despite a failed refresh', { source: 'stale-cache', ageMs: 0 }, false],
    ['dated by a clock that stepped back', { source: 'cache', ageMs: -1 }, false],
    ['whose provenance is unreported', undefined, false],
  ])('is %s: fresh %s', (_, served, fresh) => {
    expect(finalizedPublishPolicyIsFreshV1(served as never, 60_000)).toBe(fresh);
  });
});
