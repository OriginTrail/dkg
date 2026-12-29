// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { computeFlatKCRootV10 } from '../src/merkle.js';
import { isPublishedContentHere, publishedVersionFromRows, shareContentRoot, type PublishedVersionHere } from '../src/published-version-here.js';

const UAL = 'did:dkg:evm:31337/0x1111111111111111111111111111111111111111/7';
const VM = 'did:dkg:context-graph:g/_verifiable_memory/0x1111111111111111111111111111111111111111/7';
const HEAD = { metaGraph: 'did:dkg:context-graph:g/_shared_memory_meta', headSubject: `${UAL}#dkg-swm-head` };
const content = [{ subject: 'urn:a', predicate: 'urn:p', object: '"1"', graph: 'urn:shared' }];
const privateRoot = (byte: string) => ethers.getBytes(`0x${byte.repeat(32)}`);
const published = (root: string, version = '2') => [
  { published: `"${version}"^^<http://www.w3.org/2001/XMLSchema#integer>`, publishedRoot: `"${root}"` },
];
const rootOf = (...privateRoots: Uint8Array[]) => ethers.hexlify(computeFlatKCRootV10(content.map(quad => ({ ...quad, graph: '' })), privateRoots));

describe('the published version that a node holds', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });
  const node = async () => {
    const store = new OxigraphStore();
    stores.push(store);
    await store.insert(content.map(quad => ({ ...quad, graph: VM })));
    const query = vi.spyOn(store, 'query');
    const isHere = (here: PublishedVersionHere | undefined, root?: Uint8Array, noHead?: typeof HEAD, assertionVersion = '2') => isPublishedContentHere(store, here, {
      contextGraphId: 'g', kaUal: UAL, assertionVersion, publicTriples: 1, merkleRoot: () => shareContentRoot(content, root), ...(noHead ? { noHead } : {}),
    }, 'test');
    return { store, query, isHere };
  };

  it('is told by the public and the private part of its content, and the store is asked only for that content', async () => {
    const { query, isHere } = await node();
    const here = publishedVersionFromRows(published(rootOf(privateRoot('ab'))));
    // The same public part with another private part, or without one, is other content.
    expect(await isHere(here, privateRoot('cd'))).toBe(false);
    expect(await isHere(here)).toBe(false);
    expect(await isHere(here, privateRoot('ab'), undefined, '3')).toBe(false);
    expect(await isHere(undefined)).toBe(false);
    expect(query).not.toHaveBeenCalled();
    expect(await isHere(here, privateRoot('ab'))).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('is not here without its content, beside a shared copy, or beside a part of a head that is asked for', async () => {
    const here = publishedVersionFromRows(published(rootOf()));
    const partly = await node();
    await partly.store.insert([{ ...content[0]!, object: '"2"', graph: VM }]);
    expect(await partly.isHere(here)).toBe(false);
    const copied = await node();
    await copied.store.insert(content.map(quad => ({ ...quad, graph: VM.replace('_verifiable_memory', '_shared_memory') })));
    expect(await copied.isHere(here)).toBe(false);
    const { store, isHere } = await node();
    expect(await isHere(here, undefined, HEAD)).toBe(true);
    await store.insert([{ subject: HEAD.headSubject, predicate: 'urn:row', object: '"1"', graph: HEAD.metaGraph }]);
    expect(await isHere(here, undefined, HEAD)).toBe(false);
    expect(await isHere(here)).toBe(true);
  });

  it('is the latest confirmed one, and its root counts in any spelling', () => {
    const rows = [...published(rootOf().slice(2).toUpperCase()), ...published(`0x${'11'.repeat(32)}`, '1')];
    expect(publishedVersionFromRows(rows)).toEqual({ version: 2n, merkleRoot: rootOf() });
  });

  it('names no content when it has two roots, and is none without a version', async () => {
    const { isHere } = await node();
    const here = publishedVersionFromRows([...published(rootOf()), ...published(`0x${'11'.repeat(32)}`)]);
    expect(here).toEqual({ version: 2n });
    expect(await isHere(here)).toBe(false);
    expect(publishedVersionFromRows(published(rootOf(), 'two'))).toBeUndefined();
    expect(publishedVersionFromRows([])).toBeUndefined();
  });
});
