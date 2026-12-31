// SPDX-License-Identifier: Apache-2.0

/**
 * An author's list can name other content for an asset whose share this node publishes at that moment, or no longer
 * name the asset. Only the share that is being published can be recorded once the transaction is mined, so it keeps its
 * place. The node takes everything else of the list, because no other lane brings the listed assets of a graph with
 * a catalog. The round fails and the list doesn't count as applied until a later round has found that place free.
 *
 * Which lists still miss an asset is known to this process only.
 */
import type { AuthorCatalogRowV1, AuthorCatalogScopeV1 } from '@origintrail-official/dkg-core';

import type { Rfc64SemanticTransitionPreimageV1 } from '../rfc64/catalog-semantic-authority-transition-v1.js';
import { failRfc64PublicCatalogNativeV1 as fail } from '../rfc64/public-catalog-native-errors-v1.js';
import { contentDigestOf } from './later-share-than-listed.js';

type Row = Readonly<AuthorCatalogRowV1>;

/** What one round has left alone: listed assets, and rows of the list before it that have ended. */
export interface LeftForPublishV1 {
  readonly listed: string[];
  readonly ended: Row[];
}

export class ListsBesideOpenPublishV1 {
  /** By the scope of the list: its head, and the ended rows that a later round has to take away. */
  readonly #left = new Map<string, Readonly<{ head: string; ended: readonly Row[] }>>();

  /** `isPublishOpen` tells whether a publish of the asset runs here, or has sent a transaction whose result is not known. */
  constructor(private readonly isPublishOpen: (contextGraphId: string, kaUal: string) => Promise<boolean>) {}

  /**
   * Whether the content at a place stays for now, although the list has other content for it, or (without `listed`) the
   * row has ended. The caller holds the asset's write lock. No answer counts as open.
   */
  async keepsPlace(
    scope: Readonly<AuthorCatalogScopeV1>, kaUal: string, held: Readonly<Rfc64SemanticTransitionPreimageV1>, listed?: Row,
  ): Promise<boolean> {
    if (held.graphQuads.length === 0 || (listed !== undefined && contentDigestOf(held) === listed.projectionDigest)) return false;
    return this.isPublishOpen(scope.contextGraphId, kaUal).catch(() => true);
  }

  /** Whether this list was taken except for an asset that this node published at the time. */
  isIncomplete(head: string): boolean {
    return [...this.#left.values()].some((left) => left.head === head);
  }

  /**
   * Runs a round for a list, and calls `tell` when it changed shared copies: also when it failed but took the other
   * assets of the list, and when it brought what a list still missed.
   */
  async tellingOfChanges<T extends { readonly appliedHeadStatus: string; readonly activatedTripleCount: number }>(
    head: string, tell: () => void, round: () => Promise<T>,
  ): Promise<T> {
    const wasIncomplete = this.isIncomplete(head);
    try {
      const taken = await round();
      if ((taken.appliedHeadStatus === 'applied' || wasIncomplete) && taken.activatedTripleCount > 0) tell();
      return taken;
    } catch (error) {
      if (!wasIncomplete && this.isIncomplete(head)) tell();
      throw error;
    }
  }

  /** `rows` of the list before, with the ended ones that it has left. */
  withLeftRows(scopeDigest: string, rows: readonly Row[]): readonly Row[] {
    const ended = this.#left.get(scopeDigest)?.ended.filter(({ kaId }) => !rows.some((row) => row.kaId === kaId)) ?? [];
    return ended.length === 0 ? rows : [...rows, ...ended];
  }

  /** The list is the applied one from now on. */
  note(scopeDigest: string, head: string, left: LeftForPublishV1): void {
    if (left.listed.length + left.ended.length === 0) this.#left.delete(scopeDigest);
    else this.#left.set(scopeDigest, { head, ended: left.ended });
  }

  /** Ends the round of a list that is still incomplete as a failed one, so that it is repeated. */
  assertComplete({ listed, ended }: LeftForPublishV1): void {
    const count = listed.length + ended.length;
    if (count > 0) {
      fail('catalog-native-receiver-activation',
        `the list is taken except for ${count} asset(s) that this node publishes, and waits for the result of that`);
    }
  }
}
