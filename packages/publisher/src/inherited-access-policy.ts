// SPDX-License-Identifier: Apache-2.0
import type { AccessPolicy } from './access-handler.js';

/**
 * The access policy of an update whose caller names none: the policy of the version before it.
 *
 * "public" is also what a version without private content is stored with when nobody chose a policy. It therefore
 * applies to private content only if the version before the update had some. Otherwise the update gets the default for
 * its own content, as a first version does.
 */
export function inheritedAccessPolicy(
  previous: { readonly accessPolicy?: AccessPolicy; readonly hasPrivateContent: boolean },
  hasPrivateContent: boolean,
): AccessPolicy {
  const contentDefault = hasPrivateContent ? 'ownerOnly' : 'public';
  if (previous.accessPolicy === 'public' && !previous.hasPrivateContent) return contentDefault;
  return previous.accessPolicy ?? contentDefault;
}

/** Whether a stored version has private content, by its `privateTripleCount` rows. Missing or mixed rows are a no. */
export function storedPrivateContent(counts: readonly string[]): boolean {
  return counts.length > 0 && counts.every((count) => Number(count) > 0);
}
