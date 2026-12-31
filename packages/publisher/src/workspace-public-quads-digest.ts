import { createHash } from 'node:crypto';
import { compareInOneLanguage } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import { otherTextForms, textDependsOnTheStore } from './public-rows-text-forms.js';

type PublicQuad = Pick<Quad, 'subject' | 'predicate' | 'object'>;

/**
 * The digest that names the public content of a share. It covers the sorted
 * rows as text, and one content can have more than one: up to 10.2.8 a node
 * sorted them in the order of its own system language, and Blazegraph gives
 * letters such as é back in another text than the other stores. Where a digest
 * from the store or from another node is compared with content, pass it as
 * `stored`: the result then takes the form of `stored` if that is one of this
 * content.
 */
export function workspacePublicQuadsDigest(quads: readonly PublicQuad[], stored?: string): string {
  return publicQuadsUnderDigest(quads, stored).digest;
}

/**
 * `digest`, a digest of `quads` in any form, in the form that `stored` has. The
 * other forms are looked for only after the digests turned out to be different,
 * the order only by a node with another system language, and the texts only for
 * rows that stores write differently.
 */
export function workspacePublicQuadsDigestAsStored(
  quads: readonly PublicQuad[],
  digest: string,
  stored: string | undefined,
): string {
  if (stored === undefined || stored === digest || !canHaveAnotherDigest(quads)) return digest;
  return workspacePublicQuadsDigest(quads, stored) === stored ? stored : digest;
}

/**
 * The digest as above, and the rows in the text that it covers. A snapshot file
 * holds these: a node of an earlier version takes the file only if its rows
 * give the digest as they are.
 */
export function publicQuadsUnderDigest<Row extends PublicQuad>(
  quads: readonly Row[], stored?: string,
): { readonly digest: string; readonly quads: readonly Row[] } {
  const digest = digestInOrder(quads, compareInOneLanguage);
  return formOf(quads, stored, digest) ?? { digest, quads };
}

/** Whether a node can have named this content by another digest than the one that `workspacePublicQuadsDigest` gives here. */
export const canHaveAnotherDigest = (quads: readonly PublicQuad[]): boolean => systemHasItsOwnOrder() || textDependsOnTheStore(quads);

/** Whether the system language of this node can sort texts in another order than `en-US`. `und`, for an empty `LANG`, sorts like it. */
export function systemHasItsOwnOrder(): boolean {
  return !['en-US', 'und'].includes(new Intl.Collator().resolvedOptions().locale);
}

/** The form of `quads` that has the digest `stored`, or undefined when that is `digest`, the one of today, or no digest of them. */
function formOf<Row extends PublicQuad>(
  quads: readonly Row[], stored: string | undefined, digest: string,
): { readonly digest: string; readonly quads: readonly Row[] } | undefined {
  if (stored === undefined || stored === digest) return undefined;
  const ownOrder = systemHasItsOwnOrder() ? [(left: string, right: string) => left.localeCompare(right)] : [];
  if (ownOrder.some((order) => digestInOrder(quads, order) === stored)) return { digest: stored, quads };
  for (const rows of otherTextForms(quads)) {
    if ([compareInOneLanguage, ...ownOrder].some((order) => digestInOrder(rows, order) === stored)) return { digest: stored, quads: rows };
  }
  return undefined;
}

function digestInOrder(quads: readonly PublicQuad[], compare: (left: string, right: string) => number): string {
  const canonical = quads
    .map((quad) => JSON.stringify([quad.subject, quad.predicate, quad.object, '']))
    .sort(compare);
  const hash = createHash('sha256');
  hash.update('[');
  canonical.forEach((row, index) => {
    if (index > 0) hash.update(',');
    hash.update(row);
  });
  hash.update(']');
  return `sha256:${hash.digest('hex')}`;
}
