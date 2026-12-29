import { createHash } from 'node:crypto';
import { compareInOneLanguage } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';

type PublicQuad = Pick<Quad, 'subject' | 'predicate' | 'object'>;

/**
 * The digest that names the public content of a share. It covers the sorted
 * rows, so every node has to sort them alike. Up to 10.2.8 a node sorted them
 * in the order of its own system language. Where a digest from the store or
 * from another node is compared with content, pass it as `stored`: the result
 * then takes the form of `stored` if that is one of this content.
 */
export function workspacePublicQuadsDigest(quads: readonly PublicQuad[], stored?: string): string {
  return workspacePublicQuadsDigestAsStored(quads, digestInOrder(quads, compareInOneLanguage), stored);
}

/**
 * `digest`, the digest of `quads`, in the form that `stored` has. The two
 * differ only for a digest that a node with another system language wrote up to
 * 10.2.8. Only a node with such a language looks for that form, and only after
 * the digests turned out to be different.
 */
export function workspacePublicQuadsDigestAsStored(
  quads: readonly PublicQuad[],
  digest: string,
  stored: string | undefined,
): string {
  if (stored === undefined || stored === digest || !systemHasItsOwnOrder()) return digest;
  const earlier = digestInOrder(quads, (left, right) => left.localeCompare(right));
  return earlier === stored ? earlier : digest;
}

/** Whether the system language of this node can sort texts in another order than `en-US`. `und`, for an empty `LANG`, sorts like it. */
export function systemHasItsOwnOrder(): boolean {
  return !['en-US', 'und'].includes(new Intl.Collator().resolvedOptions().locale);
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
