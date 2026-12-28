// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  foreignSubGraphOwner,
  isStoredNameWord,
  isWalletNamespaceId,
  owningContextGraphId,
  storedPartStart,
} from '../src/context-graph-name-owner.js';
import { validateSubGraphName } from '../src/constants.js';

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

  it.each([`assertion/${WALLET}/plan`, 'context/7', 'context/7/_meta'])('leaves the part %s to the shorter id, whatever longer id is kept', (part) => {
    const name = `a/${part}`;
    expect(owningContextGraphId(name, keeps('a', name))).toBe('a');
    expect(owningContextGraphId(name, keeps('a', `a/${part.split('/')[0]}`))).toBe('a');
    expect(owningContextGraphId(`a/b/${part}`, keeps('a', 'a/b', `a/b/${part}`))).toBe('a/b');
    // Without a shorter kept id it stands for itself.
    expect(owningContextGraphId(name, keeps(name))).toBe(name);
  });

  it('gives an id that only has such a word its own names', () => {
    for (const id of ['a/assertion', 'a/context', 'a/draft', 'a/context/notes', 'a/assertion/notes']) {
      expect(owningContextGraphId(`${id}/_meta`, keeps('a', id)), id).toBe(id);
    }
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

describe('isWalletNamespaceId', () => {
  it('is true for a bare address only', () => {
    expect(isWalletNamespaceId(WALLET)).toBe(true);
    expect(isWalletNamespaceId(`${WALLET}/notes`)).toBe(false);
    expect(isWalletNamespaceId(`0x${'ab'.repeat(32)}`)).toBe(false);
    expect(isWalletNamespaceId('notes')).toBe(false);
  });
});

describe('the words of stored names', () => {
  it('are the partitions, drafts and numbered parts', () => {
    for (const word of ['_meta', '_x', 'assertion', 'context', 'draft']) expect(isStoredNameWord(word), word).toBe(true);
    for (const word of ['notes', 'drafts', 'contexts', 'Assertion', 'a_b', '']) expect(isStoredNameWord(word), word).toBe(false);
  });

  it('are refused as the name of a sub-graph', () => {
    for (const word of ['_meta', 'assertion', 'context', 'draft']) expect(validateSubGraphName(word).valid, word).toBe(false);
    expect(validateSubGraphName('drafts').valid).toBe(true);
  });

  it('begin a part where the id before them ends', () => {
    expect(storedPartStart(`a/b/assertion/${WALLET}/plan`)).toBe(3);
    expect(storedPartStart('a/context/12')).toBe(1);
    for (const name of ['a', 'a/assertion', `a/assertion/${WALLET}`, 'a/assertion/notes/x', 'a/context/x7']) expect(storedPartStart(name), name).toBe(-1);
  });
});
