// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { contextGraphAssertionUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import type { extractFromMarkdown } from '../extraction/index.js';

/** Stable named-WM identity: the authenticated lane, graph, session, turn and file all bind it. */
export function buildMemoryTurnIdentity(input: {
  contextGraphId: string;
  subGraphName?: string;
  sessionUri?: string;
  effectiveTurnId: string;
  fileHash: string;
  agentAddress?: string;
}): { assertionName: string; turnUri: string } {
  const { contextGraphId, subGraphName, sessionUri, effectiveTurnId, fileHash, agentAddress } = input;
  const turnIdentity = {
    contextGraphId,
    subGraphName: subGraphName ?? null,
    sessionUri: sessionUri ?? null,
    turnId: effectiveTurnId,
    fileHash,
    agent: agentAddress,
  };
  const turnDigest = createHash('sha256').update(JSON.stringify(turnIdentity)).digest('hex');
  const assertionName = `turn-${turnDigest.slice(0, 32)}`;
  const turnUri = `did:dkg:context-graph:${contextGraphId}/turn/${assertionName}`;

  return { assertionName, turnUri };
}

/** The part of a turn's text that is kept in its content. */
export const MEMORY_TURN_BODY_CHARS = 2000;

/** Build content only; the lifecycle writer chooses the tenant's WM graph. */
export function memoryTurnToQuads(input: {
  markdown: string; turnUri: string; effectiveTurnId: string; agentDid: string; now: string;
  sessionUri?: string;
  extractResult: ReturnType<typeof extractFromMarkdown>;
  semanticTriples: ReadonlyArray<{ subject: string; predicate: string; object: string }>;
}): Quad[] {
  const { markdown, turnUri, effectiveTurnId, agentDid, now, sessionUri, extractResult, semanticTriples } = input;
  const assertionGraphPlaceholder = '';
  const quads: Array<{ subject: string; predicate: string; object: string; graph: string }> = [];

  // Content triples from structural extraction
  for (const t of extractResult.triples) {
    quads.push({ ...t, graph: assertionGraphPlaceholder });
  }
  // Source-file linkage from extractor (rows 1 + 3)
  for (const t of extractResult.sourceFileLinkage) {
    quads.push({ ...t, graph: assertionGraphPlaceholder });
  }
  // Semantic triples (if any)
  for (const t of semanticTriples) {
    quads.push({ ...t, graph: assertionGraphPlaceholder });
  }

  // Ensure the turn is typed as a ConversationTurn
  quads.push({
    subject: turnUri,
    predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
    object: 'http://schema.org/ConversationTurn',
    graph: assertionGraphPlaceholder,
  });
  quads.push({
    subject: turnUri,
    predicate: 'http://schema.org/name',
    object: JSON.stringify(`Conversation turn ${effectiveTurnId}`),
    graph: assertionGraphPlaceholder,
  });
  // Persist the markdown body so the UI can display turn content
  // without fetching the source file separately
  const truncatedBody = markdown.length > MEMORY_TURN_BODY_CHARS ? markdown.slice(0, MEMORY_TURN_BODY_CHARS) + '...' : markdown;
  quads.push({
    subject: turnUri,
    predicate: 'http://schema.org/description',
    object: JSON.stringify(truncatedBody),
    graph: assertionGraphPlaceholder,
  });
  // Source content type
  quads.push({
    subject: turnUri,
    predicate: 'http://dkg.io/ontology/sourceContentType',
    object: JSON.stringify('text/markdown'),
    graph: assertionGraphPlaceholder,
  });
  // Agent attribution
  quads.push({
    subject: turnUri,
    predicate: 'http://schema.org/agent',
    object: agentDid,
    graph: assertionGraphPlaceholder,
  });
  // Timestamp
  quads.push({
    subject: turnUri,
    predicate: 'http://schema.org/dateCreated',
    object: `"${now}"^^<http://www.w3.org/2001/XMLSchema#dateTime>`,
    graph: assertionGraphPlaceholder,
  });

  // Session linking (if session URI provided)
  if (sessionUri && typeof sessionUri === 'string') {
    quads.push({
      subject: turnUri,
      predicate: 'http://schema.org/isPartOf',
      object: sessionUri,
      graph: assertionGraphPlaceholder,
    });
    quads.push({
      subject: sessionUri,
      predicate: 'http://schema.org/hasPart',
      object: turnUri,
      graph: assertionGraphPlaceholder,
    });
  }

  return quads;
}

/** Ingestion is WM-only: callers explicitly finalize/share/publish with the named lifecycle. */
export async function writeMemoryTurnAssertion(
  assertion: Pick<DKGAgent['assertion'], 'create' | 'write'>,
  input: { contextGraphId: string; assertionName: string; quads: Quad[]; subGraphName?: string; agentAddress?: string },
  file?: { store: Pick<DKGAgent['store'], 'insert'>; hash: string; agentAddress: string },
): Promise<string> {
  const { contextGraphId, assertionName, quads, subGraphName, agentAddress } = input;
  const assertionWriteOptions = {
    ...(subGraphName ? { subGraphName } : {}),
    ...(agentAddress ? { agentAddress: agentAddress } : {}),
  };
  const targetGraph = await assertion.create(
      contextGraphId,
      assertionName,
      Object.keys(assertionWriteOptions).length > 0 ? assertionWriteOptions : undefined,
    );
  await assertion.write(
      contextGraphId,
      assertionName,
      quads,
      Object.keys(assertionWriteOptions).length > 0 ? assertionWriteOptions : undefined,
    );
  // The record of whose file it is. A turn is not a completed import, so it has no source hash.
  if (file) await file.store.insert([{
    subject: contextGraphAssertionUri(contextGraphId, agentAddress ?? file.agentAddress, assertionName, subGraphName),
    predicate: 'http://dkg.io/ontology/mdIntermediateHash',
    object: JSON.stringify(file.hash),
    graph: contextGraphMetaUri(contextGraphId),
  }]);
  return targetGraph;
}
