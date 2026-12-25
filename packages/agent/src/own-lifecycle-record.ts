// SPDX-License-Identifier: Apache-2.0
import type { DKGPublisher } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { PublishedNamedKaVmLifecycleWriter } from './named-ka-vm-lifecycle.js';

/** What a node needs to recognise its own assets, and to change their lifecycle records. */
export interface OwnAssetHost {
  readonly store: TripleStore;
  readonly writeLocks: Map<string, Promise<void>>;
  readonly publisher: DKGPublisher;
  readonly stampPublished: PublishedNamedKaVmLifecycleWriter;
  /** Everyone this node writes records for. Asked only when a row could be about one of them. */
  readonly ownAuthors: () => Iterable<string | undefined>;
  readonly warn: (message: string) => void;
}

/** The asset that a lifecycle record of this node is about. */
export interface OwnLifecycleRecord {
  readonly contextGraphId: string;
  readonly lifecycle: string;
  /** As the record spells it. */
  readonly author: string;
  readonly name: string;
  readonly subGraphName?: string;
}

/** Whether a node writes the records of `author`. Asks for its authors once, at the first question. */
export function ownAuthorCheck(ownAuthors: OwnAssetHost['ownAuthors']): (author: string) => boolean {
  let authors: ReadonlySet<string> | undefined;
  return author => (authors ??= new Set([...ownAuthors()].flatMap(own => own ? [own.toLowerCase()] : []))).has(author.toLowerCase());
}

/**
 * The own asset whose record, or event of a record, `subject` is:
 * `urn:dkg:assertion:<context graph>:[<sub-graph>:]<author>:<name>`, then
 * `/event/<id>` for an event.
 */
export function parseOwnLifecycleRecord(
  subject: string, contextGraphId: string, isOwnAuthor: (author: string) => boolean,
): OwnLifecycleRecord | undefined {
  const prefix = `urn:dkg:assertion:${contextGraphId}:`;
  if (!subject.startsWith(prefix)) return undefined;
  // A name has no slash.
  const event = subject.indexOf('/event/', prefix.length);
  const lifecycle = event < 0 ? subject : subject.slice(0, event);
  const [first = '', second = '', ...rest] = lifecycle.slice(prefix.length).split(':');
  if (isOwnAuthor(first)) return { contextGraphId, lifecycle, author: first, name: [second, ...rest].join(':') };
  if (!isOwnAuthor(second)) return undefined;
  return { contextGraphId, lifecycle, author: second, name: rest.join(':'), subGraphName: first };
}
