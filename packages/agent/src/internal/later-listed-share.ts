// SPDX-License-Identifier: Apache-2.0
import {
  deriveCanonicalGraphScopedAuthorSealPlacementV1, isSafeIri, sparqlIri,
  type AssertionCoordinateV1, type ContextGraphIdV1, type EvmAddressV1,
} from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';

import { graphHoldsContent, resolveStoredHead } from '../sync/requester/swm-stored-head-proof.js';

const DKG = 'http://dkg.io/ontology/';
const XSD_DATE_TIME = 'http://www.w3.org/2001/XMLSchema#dateTime';

type Copy = Readonly<{ contextGraphId: string; subGraphName?: string; cutoff: string }>;

/**
 * A signed list can write a later share of an asset into the copy that an
 * expired head describes, and such a share has no head of its own. The author's
 * seal, which comes with the list, says when it was finished. This is SPARQL that
 * binds `?sealedLater` when that is within the limit; empty where there are no
 * lists that say so.
 */
export function laterSealPattern({ contextGraphId, subGraphName, cutoff }: Copy, kaUal: string): string {
  const authorAddress = /\/(0x[0-9a-f]{40})\/\d+$/i.exec(kaUal)?.[1]?.toLowerCase();
  if (subGraphName !== undefined || !authorAddress) return '';
  // The seals of a graph's lists are all in one place, whatever the name of the asset.
  const { metaGraph } = deriveCanonicalGraphScopedAuthorSealPlacementV1({
    contextGraphId: contextGraphId as ContextGraphIdV1, subGraphName: null,
    authorAddress: authorAddress as EvmAddressV1, assertionCoordinate: 'any' as AssertionCoordinateV1,
  });
  return `OPTIONAL { GRAPH ${sparqlIri(metaGraph)} { ?sealedShare <${DKG}kaUal> ${sparqlIri(kaUal)} ; <${DKG}assertionFinalizedAt> ?sealedLater }
      FILTER(?sealedLater >= "${cutoff}"^^<${XSD_DATE_TIME}>) }`;
}

/** Whether the copy is another one than its head describes. An older share can also arrive after the list, and leave the later seal behind. */
export async function holdsAnotherShareThanItsHead(store: TripleStore, { contextGraphId, subGraphName }: Copy, kaUal: string, assertionGraph: string): Promise<boolean> {
  const head = isSafeIri(assertionGraph) ? await resolveStoredHead(store, contextGraphId, { kaUal, subGraphName }) : undefined;
  return head !== undefined && !await graphHoldsContent(store, assertionGraph, head);
}
