// SPDX-License-Identifier: Apache-2.0
import { assertQuadLiteralsMutf8Safe, formatSparqlTerm } from '@origintrail-official/dkg-core';
import { formatCanonicalRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import type { Quad } from '@origintrail-official/dkg-storage';
import { hashAgentToken, type AgentKeyRecord } from './agent-keystore.js';

function metadataLiteral(field: string, value: string): string {
  if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value)) {
    throw new Error(`Agent ${field} must be a valid Unicode string`);
  }
  return formatCanonicalRdfLiteralTerm({ kind: 'plain', value });
}

/** Check the exact RDF terms before durable credentials or replay metadata can become visible. */
export function agentRegistrationQuads(record: AgentKeyRecord, graph: string): Quad[] {
  const agentUri = `did:dkg:agent:${record.agentAddress}`;
  const DKG = 'https://dkg.network/ontology#';
  const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
  const SCHEMA_NAME = 'https://schema.org/name';

  const quads: Quad[] = [
    { subject: agentUri, predicate: RDF_TYPE, object: `${DKG}Agent`, graph },
    { subject: agentUri, predicate: SCHEMA_NAME, object: metadataLiteral('name', record.name), graph },
    { subject: agentUri, predicate: `${DKG}agentAddress`, object: `"${record.agentAddress}"`, graph },
    { subject: agentUri, predicate: `${DKG}agentMode`, object: `"${record.mode}"`, graph },
    { subject: agentUri, predicate: `${DKG}agentAuthTokenHash`, object: `"${hashAgentToken(record.authToken)}"`, graph },
    { subject: agentUri, predicate: `${DKG}createdAt`, object: `"${record.createdAt}"`, graph },
  ];
  if (record.publicKey) {
    quads.push({ subject: agentUri, predicate: `${DKG}publicKey`, object: `"${record.publicKey}"`, graph });
  }
  quads.push(...encryptionKeyQuads(record, graph));
  if (record.framework !== undefined) {
    quads.push({ subject: agentUri, predicate: 'https://dkg.origintrail.io/skill#framework', object: metadataLiteral('framework', record.framework), graph });
  }

  return checkedQuads(quads, 'agent registration');
}

/** The RDF that advertises an agent's workspace encryption keys and their signed revocations. */
export function agentEncryptionKeyQuads(record: AgentKeyRecord, graph: string): Quad[] {
  return checkedQuads(encryptionKeyQuads(record, graph), 'agent encryption keys');
}

function checkedQuads(quads: Quad[], label: string): Quad[] {
  assertQuadLiteralsMutf8Safe(quads, { label });
  for (const quad of quads) formatSparqlTerm(quad.object, { position: 'object' });
  return quads;
}

function encryptionKeyQuads(record: AgentKeyRecord, graph: string): Quad[] {
  const agentUri = `did:dkg:agent:${record.agentAddress}`;
  const DKG = 'https://dkg.network/ontology#';
  const quads: Quad[] = [];
  // Emit one (publicEncryptionKey, algorithm, proof) tuple per registered key
  // — the resolver collects every authenticated key into the recipient set, so
  // multi-key agents need all entries present in RDF. For revoked keys we
  // additionally publish wallet-signed revocation triples on the key URI; the
  // resolver honours them and skips the key. Self-sovereign agents whose
  // entries lack a private half are still authenticatable via their proof
  // (private bytes never leave the originating node anyway).
  for (const entry of record.workspaceEncryptionKeys) {
    quads.push(
      { subject: agentUri, predicate: `${DKG}publicEncryptionKey`, object: `"${entry.publicEncryptionKey}"`, graph },
      { subject: agentUri, predicate: `${DKG}encryptionKeyAlgorithm`, object: `"${entry.encryptionKeyAlgorithm}"`, graph },
      { subject: agentUri, predicate: `${DKG}encryptionKeyProof`, object: `"${entry.encryptionKeyProof}"`, graph },
    );
    if (entry.revokedAt && entry.revocationProof) {
      quads.push(
        { subject: entry.encryptionKeyId, predicate: `${DKG}revokedAt`, object: `"${entry.revokedAt}"`, graph },
        { subject: entry.encryptionKeyId, predicate: `${DKG}revokedBy`, object: agentUri, graph },
        { subject: entry.encryptionKeyId, predicate: `${DKG}encryptionKeyRevocationProof`, object: `"${entry.revocationProof}"`, graph },
      );
    }
  }
  return quads;
}
