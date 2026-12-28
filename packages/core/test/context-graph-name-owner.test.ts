// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  foreignSubGraphOwner,
  isWalletNamespaceId,
  overlappingContextGraph,
  owningContextGraphId,
} from '../src/context-graph-name-owner.js';

const WALLET = `0x${'ab'.repeat(20)}`;
const keeps = (...ids: string[]) => (id: string) => ids.includes(id);

describe('owningContextGraphId', () => {
  it.each([
    ['an id without a slash', 'notes', ['notes'], 'notes'],
    ['a wallet id', `${WALLET}/notes`, [`${WALLET}/notes`], `${WALLET}/notes`],
    ['a sub-graph of a wallet id', `${WALLET}/notes/chat`, [`${WALLET}/notes`], `${WALLET}/notes`],
    ['a sub-graph of an id that is just the address', `${WALLET}/chat`, [WALLET], WALLET],
    ['a deeper id over the shorter one', 'a/b/c', ['a', 'a/b', 'a/b/c'], 'a/b/c'],
    ['a partition of the deeper id', 'a/b/_shared_memory/0x1/7', ['a', 'a/b'], 'a/b'],
    ['a partition of the shorter id', 'a/_meta', ['a', 'a/b'], 'a'],
    ['a name that only starts with the same letters', 'notes2/chat', ['notes'], undefined],
    ['a name nothing kept matches', 'a/b', ['b', 'a/b/c'], undefined],
  ])('names the longest kept id: %s', (_title, name, kept, owner) => {
    expect(owningContextGraphId(name, keeps(...kept))).toBe(owner);
    expect(owningContextGraphId(`did:dkg:context-graph:${name}`, keeps(...kept))).toBe(owner);
  });

  it('leaves a partition segment to the shorter id, and an older id with one to itself', () => {
    expect(owningContextGraphId('a/_private', keeps('a', 'a/_private'))).toBe('a');
    expect(owningContextGraphId('a/_private/b', keeps('a', 'a/_private/b'))).toBe('a');
    expect(owningContextGraphId('a/_v1/b', keeps('a/_v1'))).toBe('a/_v1');
  });

  it('asks once for each prefix of the name and reads nothing else', () => {
    const asked: string[] = [];
    owningContextGraphId('a/b/c', (id) => { asked.push(id); return false; });
    expect(asked).toEqual(['a', 'a/b', 'a/b/c']);
  });
});

describe('foreignSubGraphOwner', () => {
  it('finds no other owner for an ordinary sub-graph', () => {
    expect(foreignSubGraphOwner('a', 'b', keeps('a'))).toBeUndefined();
    expect(foreignSubGraphOwner(`${WALLET}/notes`, 'chat', keeps(`${WALLET}/notes`, `${WALLET}/other`))).toBeUndefined();
    expect(foreignSubGraphOwner('a', undefined, keeps('a', 'a/b'))).toBeUndefined();
  });

  it('finds no other owner when only the parent of the context graph is kept', () => {
    expect(foreignSubGraphOwner('a/b', 'c', keeps('a'))).toBeUndefined();
  });

  it('names the context graph whose id is the whole name, whether or not the parent is kept', () => {
    expect(foreignSubGraphOwner('a', 'b', keeps('a', 'a/b'))).toBe('a/b');
    expect(foreignSubGraphOwner('a', 'b', keeps('a/b'))).toBe('a/b');
    expect(foreignSubGraphOwner(WALLET, 'notes', keeps(`${WALLET}/notes`))).toBe(`${WALLET}/notes`);
  });
});

describe('overlappingContextGraph', () => {
  const overlap = (id: string, ...kept: string[]) => overlappingContextGraph(id, kept, keeps(...kept));

  it('leaves ids alone that share only the wallet address or some letters', () => {
    expect(overlap(`${WALLET}/notes`, `${WALLET}/other`, 'agents')).toBeUndefined();
    expect(overlap('notes', 'notes2', 'notes-old/x')).toBeUndefined();
  });

  it('leaves an id alone that is kept already, also beside an overlapping one', () => {
    expect(overlap('a', 'a', 'a/b')).toBeUndefined();
    expect(overlap('a/b', 'a', 'a/b')).toBeUndefined();
  });

  it('finds the kept context graph in both directions', () => {
    expect(overlap('a/b', 'a')).toEqual({ keptId: 'a', relation: 'inside' });
    expect(overlap('a/b/c', 'a', 'a/b')).toEqual({ keptId: 'a/b', relation: 'inside' });
    expect(overlap('a', 'a/b')).toEqual({ keptId: 'a/b', relation: 'around' });
    expect(overlap(WALLET, `${WALLET}/notes`)).toEqual({ keptId: `${WALLET}/notes`, relation: 'around' });
  });
});

describe('isWalletNamespaceId', () => {
  it('is true for a bare address only', () => {
    expect(isWalletNamespaceId(WALLET)).toBe(true);
    expect(isWalletNamespaceId(`${WALLET}/notes`)).toBe(false);
    expect(isWalletNamespaceId(`0x${'ab'.repeat(32)}`)).toBe(false);
    expect(isWalletNamespaceId('notes')).toBe(false);
  });
});
