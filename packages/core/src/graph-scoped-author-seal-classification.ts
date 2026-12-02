// SPDX-License-Identifier: Apache-2.0
import type { AssertionSeal, GraphScopedAssertionSealCandidate } from './assertion-seal.js';
import { parseContextGraphAssertionUri } from './constants.js';
import { GRAPH_KA_CONTENT_SCOPE_VERSION, parseDeterministicKnowledgeAssetUal } from './ka-content-scope.js';

/** Shared signing-identity classification after a representation's strict decoding. */
export function hasGraphScopedSealAuthorIdentity(seal: AssertionSeal | undefined): seal is AssertionSeal {
  try {
    return seal !== undefined && seal.contentScopeVersion === GRAPH_KA_CONTENT_SCOPE_VERSION
      && seal.kaUal !== undefined
      && parseDeterministicKnowledgeAssetUal(seal.kaUal).agentAddress.toLowerCase() === seal.authorAddress.toLowerCase();
  } catch { return false; }
}

/** Bind a structurally decoded seal to its physical author coordinate; no signature admission. */
export function bindGraphScopedSealAuthorCoordinate(
  seal: AssertionSeal | undefined,
  subject: string,
): GraphScopedAssertionSealCandidate | undefined {
  const coordinate = parseContextGraphAssertionUri(subject);
  return seal && coordinate && coordinate.agentAddress.toLowerCase() === seal.authorAddress.toLowerCase()
    ? { seal, coordinate } : undefined;
}
