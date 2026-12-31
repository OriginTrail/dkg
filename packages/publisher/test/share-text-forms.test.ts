// SPDX-License-Identifier: Apache-2.0

/**
 * One content, two texts: Blazegraph answers a CONSTRUCT in ASCII, the other
 * stores with the letters. The digest of a share is over the text, so content is
 * compared with a digest on record in both.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { digestInOrderOf, useSystemLanguage } from '../../../scripts/testing/system-language.js';
import * as forms from '../src/public-rows-text-forms.js';
import { canHaveAnotherDigest, publicQuadsUnderDigest, workspacePublicQuadsDigest, workspacePublicQuadsDigestAsStored } from '../src/workspace-public-quads-digest.js';
import { nodeWithShare, UAL } from './_helpers/earlier-share.js';
import { resolveKnowledgeAssetWorkspaceHead } from '../src/workspace-resolution.js';

const rowsOf = (...objects: string[]) => objects.map((object, row) => ({ subject: 'urn:asset:kafić', predicate: `urn:says:${row}`, object, graph: '' }));
const digestOf = (...objects: string[]) => digestInOrderOf('en-US', rowsOf(...objects));
/** With letters, and as Blazegraph writes it. */
const PAIRS: ReadonlyArray<readonly [what: string, letters: string, ascii: string]> = [
  ['a letter', '"café"', String.raw`"caf\u00E9"`],
  ['a letter with a language tag', '"čaj"@hr', String.raw`"\u010Daj"@hr`],
  ['an emoji', '"\u{1F389}"', String.raw`"\uD83C\uDF89"`],
  ['a letter in the IRI of a datatype', '"5"^^<urn:unit:kafić>', String.raw`"5"^^<urn:unit:kafi\u0107>`],
  ['a letter beside quotes, a backslash and line ends', String.raw`"\"é\" \\ \n \r \t"`, String.raw`"\"\u00E9\" \\ \n \r \t"`],
  ['control characters', String.raw`"\b \f \u0001 \u007F"`, String.raw`"\u0008 \u000C \u0001 \u007F"`],
  ['a backslash before what looks like an escape', String.raw`"é \\u00E9"`, String.raw`"\u00E9 \\u00E9"`],
];

let system: ReturnType<typeof useSystemLanguage> | undefined;
afterEach(() => { system?.end(); system = undefined; vi.restoreAllMocks(); });

describe('the digest of a share whose text depends on the store', () => {
  it.each(PAIRS)('is found in both texts: %s', (_what, letters, ascii) => {
    expect(workspacePublicQuadsDigest(rowsOf(letters), digestOf(ascii))).toBe(digestOf(ascii));
    expect(workspacePublicQuadsDigest(rowsOf(ascii), digestOf(letters))).toBe(digestOf(letters));
    expect(workspacePublicQuadsDigest(rowsOf(ascii))).toBe(digestOf(ascii));
  });

  it('is found in both texts by a node whose system language sorts differently', () => {
    const [letters, ascii] = [PAIRS.map(([, text]) => text), PAIRS.map(([, , text]) => text)].map((texts) => rowsOf('"aa"', '"b"', ...texts));
    system = useSystemLanguage('da-DK');
    for (const language of ['en-US', 'da-DK']) {
      expect(workspacePublicQuadsDigest(letters!, digestInOrderOf(language, ascii!))).toBe(digestInOrderOf(language, ascii!));
      expect(workspacePublicQuadsDigest(ascii!, digestInOrderOf(language, letters!))).toBe(digestInOrderOf(language, letters!));
    }
  });

  it.each([
    ['another letter', '"café"', '"cafe"'],
    ['the name of the letter instead of it', '"café"', String.raw`"caf\\u00E9"`],
    ['another language tag', '"čaj"@hr', String.raw`"\u010Daj"@sl`],
    ['a letter composed of two', '"café"', String.raw`"cafe\u0301"`],
    ['a datatype more', '"café"', String.raw`"caf\u00E9"^^<urn:unit>`],
  ])('is not taken for that of other content: %s', (_what, held, other) => {
    expect(workspacePublicQuadsDigest(rowsOf(held), digestOf(other))).toBe(digestOf(held));
    expect(workspacePublicQuadsDigest(rowsOf(other), digestOf(held))).toBe(digestOf(other));
  });

  it('leaves a text alone that is not a whole literal', () => {
    const broken = String.raw`"half an emoji \uD83C"`;
    expect(workspacePublicQuadsDigest(rowsOf(broken), digestOf('"other"'))).toBe(digestOf(broken));
    expect(forms.literalsNotEveryStoreTakes(rowsOf(broken, '"café"', String.raw`"\uD83C\uDF89"`, String.raw`"caf\\u00E9"`, 'urn:a:é'))).toEqual([broken]);
  });

  it('is worked out once when it matches at once, and for rows that every store writes alike', () => {
    const other = vi.spyOn(forms, 'otherTextForms');
    expect(workspacePublicQuadsDigest(rowsOf('"café"'), digestOf('"café"'))).toBe(digestOf('"café"'));
    expect(other).not.toHaveBeenCalled();
    const plain = rowsOf('"plain"', String.raw`"a \"b\" \\ \n"`, 'urn:asset:kafić');
    expect([...forms.otherTextForms(plain)]).toEqual([]);
    system = useSystemLanguage('en-US');
    expect([canHaveAnotherDigest(plain), canHaveAnotherDigest(rowsOf('"café"'))]).toEqual([false, true]);
    system.end();
    system = useSystemLanguage('da-DK');
    expect(canHaveAnotherDigest(plain)).toBe(true);
  });

  it('is found from a digest of the content in either text', () => {
    const [, letters, ascii] = PAIRS[0]!;
    for (const [held, digest, stored] of [[letters, ascii, letters], [ascii, letters, ascii], [letters, letters, ascii]] as const) {
      expect(workspacePublicQuadsDigestAsStored(rowsOf(held), digestOf(digest), digestOf(stored))).toBe(digestOf(stored));
      expect(workspacePublicQuadsDigestAsStored(rowsOf(held), digestOf(digest), digestOf('"other"'))).toBe(digestOf(digest));
    }
  });

  it('is of rows that every store takes, with the terms as they were', () => {
    expect(forms.rowsForEveryStore(rowsOf(...PAIRS.map(([, , ascii]) => ascii)))).toEqual(rowsOf(...PAIRS.map(([, letters]) => letters)));
    const typed = String.raw`"caf\u00E9"^^<http://www.w3.org/2001/XMLSchema#string>`;
    expect(forms.rowsForEveryStore(rowsOf(typed, '"plain"'))).toEqual(rowsOf('"café"^^<http://www.w3.org/2001/XMLSchema#string>', '"plain"'));
  });

  it('comes with the rows in the text that it covers', () => {
    const [, letters, ascii] = PAIRS[0]!;
    expect(publicQuadsUnderDigest(rowsOf(letters), digestOf(ascii))).toEqual({ digest: digestOf(ascii), quads: rowsOf(ascii) });
    expect(publicQuadsUnderDigest(rowsOf(ascii), digestOf(letters))).toEqual({ digest: digestOf(letters), quads: rowsOf(letters) });
    expect(publicQuadsUnderDigest(rowsOf(letters), digestOf('"other"'))).toEqual({ digest: digestOf(letters), quads: rowsOf(letters) });
  });
});

it('gives a direct update the digest of the share it repeats, and a file that has this digest as it is', async () => {
  const node = await nodeWithShare();
  const [letters, ascii] = [rowsOf('"café"'), rowsOf(String.raw`"caf\u00E9"`)];
  await node.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({ ...node.share, quads: ascii });
  const { snapshots, put } = { snapshots: new Map<string, readonly { object: string }[]>(), put: vi.spyOn(node.publicSnapshotStore, 'putSnapshot') };
  const staged = await node.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({ ...node.share, quads: letters, shareOperationId: 'direct-update' });
  for (const [{ digest, quads }] of put.mock.calls) snapshots.set(digest, quads);

  expect(staged.publicQuadsDigest).toBe(digestInOrderOf('en-US', ascii));
  expect([...snapshots].map(([digest, quads]) => [digest, quads.map(({ object }) => object)])).toEqual([[staged.publicQuadsDigest, [String.raw`"caf\u00E9"`]]]);
  const head = await resolveKnowledgeAssetWorkspaceHead({ store: node.store, graphManager: node.graphManager, contextGraphId: node.share.contextGraphId, kaUal: UAL });
  expect(head).toMatchObject({ shareOperationIds: ['queued-share'], publicQuadsDigest: staged.publicQuadsDigest });
});
