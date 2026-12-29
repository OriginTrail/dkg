import { setTimeout as sleep } from 'node:timers/promises';
import {
  assertionLifecycleUri, assertSafeIri, contextGraphAssertionUri, contextGraphMetaUri,
  parseAssertionSealQuads,
} from '@origintrail-official/dkg-core';
import type { QueryResult, TripleStore } from '@origintrail-official/dkg-storage';
import { parsePromoteOperationIntent, type PromoteOperationIntent } from './promote-operation-intent.js';

export type PersistedPromoteOperation = { kind: 'absent' } | { kind: 'legacy'; operationId: string }
  | { kind: 'complete'; intent: PromoteOperationIntent };

/** Also used by the bounded compare-after-insert claim check. */
export function parsePromoteLifecycleLiteral(raw: string | undefined, lifecycle: string, code: string): string | undefined {
  if (raw === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value === 'string' && value.length > 0) return value;
  } catch { /* Report the existing typed corruption contract below. */ }
  throw Object.assign(new Error(`Graph-scoped assertion lifecycle <${lifecycle}> contains malformed state`), { code });
}

/** Read under the lifecycle lock. Decode operation metadata only after stale-marker cleanup. */
export async function readAssertionPromoteEvidence(
  store: TripleStore, contextGraphId: string, name: string, agentAddress: string, subGraphName?: string,
) {
  const subject = assertSafeIri(contextGraphAssertionUri(contextGraphId, agentAddress, name, subGraphName));
  const lifecycle = assertSafeIri(assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName));
  const graph = assertSafeIri(contextGraphMetaUri(contextGraphId));
  const result = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> {
    VALUES ?s { <${subject}> <${lifecycle}> } ?s ?p ?o
  } }`);
  const fail = (code: string, detail: string): never => {
    throw Object.assign(new Error(`Graph-scoped assertion lifecycle <${lifecycle}> ${detail}`), { code });
  };
  if (result.type !== 'quads') fail('KA_LIFECYCLE_STATE_CORRUPT', 'could not be read safely');
  const quads = result.type === 'quads' ? result.quads : [];
  const rows = (predicate: string) => quads.filter(q => q.subject === lifecycle && q.predicate === `http://dkg.io/ontology/${predicate}`);
  const literal = (predicate: string, code: string): string | undefined => {
    const matches = rows(predicate);
    if (matches.length > 1) fail(`${code}_CONFLICT`, `has conflicting ${predicate} values`);
    return parsePromoteLifecycleLiteral(matches[0]?.object, lifecycle, `${code}_CORRUPT`);
  };
  let operation: PersistedPromoteOperation | undefined;
  return {
    seal: parseAssertionSealQuads(quads, subject),
    hasPersistedIntent: rows('promoteOperationIntent').length > 0,
    readLayer: () => literal('memoryLayer', 'KA_LIFECYCLE_LAYER'),
    readOperation: (): PersistedPromoteOperation => {
      if (operation) return operation;
      // Check both cardinalities before literal parsing, retaining the original error precedence.
      if (rows('shareOperationId').length > 1) fail('KA_SHARE_OPERATION_ID_CONFLICT', 'has conflicting durable share operation IDs');
      if (rows('promoteOperationIntent').length > 1) fail('KA_PROMOTE_OPERATION_INTENT_CONFLICT', 'has conflicting durable promote intent');
      const operationId = literal('shareOperationId', 'KA_SHARE_OPERATION_ID');
      const rawIntent = literal('promoteOperationIntent', 'KA_PROMOTE_OPERATION_INTENT');
      if (!operationId && rawIntent) fail('KA_PROMOTE_OPERATION_INTENT_CONFLICT', 'has promote intent without an operation ID');
      operation = operationId
        ? rawIntent ? { kind: 'complete', intent: parsePromoteOperationIntent(rawIntent, operationId) }
          : { kind: 'legacy', operationId }
        : { kind: 'absent' };
      return operation;
    },
  };
}

/** LIMIT 2 distinguishes one binding from at least two. Never retain raw values in diagnostics. */
function claimColumn(result: QueryResult, column: 'id' | 'intent', expected: string) {
  if (result.type !== 'bindings') return 'not-bindings';
  if (!result.bindings.length) return 'missing';
  if (result.bindings.length > 1) return 'multiple';
  const raw = result.bindings[0]?.[column];
  if (raw === undefined) return 'unbound';
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value === 'string' && value.length > 0) return value === expected ? 'match' : 'different';
  } catch { /* Only the shape of this result may leave the comparison. */ }
  return 'malformed';
}

/** What the two reads say about a claim. Holds no raw values either. */
function compareClaim(ids: QueryResult, intents: QueryResult, operationId: string, serializedIntent: string) {
  const id = claimColumn(ids, 'id', operationId);
  const intent = claimColumn(intents, 'intent', serializedIntent);
  const outcome = id === 'match' && intent === 'match' ? 'match'
    : id === 'malformed' || intent === 'malformed' ? 'corrupt'
      : id === 'different' || intent === 'different' || id === 'multiple' || intent === 'multiple' ? 'conflicting'
        : 'inconclusive';
  return { outcome, id, intent } as const;
}

/** How long to wait before each further look at a claim that came back without one of its values. */
const CLAIM_LOOK_PAUSES_MS = [10, 100, 500];

/**
 * Compare both independent reads. Missing data alone is no evidence of another writer: a store
 * can answer one read without a value that it has, and gives it at the next one. So both are
 * read again then, and only a claim that stays incomplete is refused.
 */
export async function promoteClaimRefusal(
  readClaim: () => Promise<readonly [ids: QueryResult, intents: QueryResult]>,
  operationId: string, serializedIntent: string,
) {
  const look = async () => compareClaim(...await readClaim(), operationId, serializedIntent);
  let claim = await look();
  for (const pauseMs of CLAIM_LOOK_PAUSES_MS) {
    if (claim.outcome !== 'inconclusive') break;
    await sleep(pauseMs);
    claim = await look();
  }
  const { outcome, id, intent } = claim;
  if (outcome === 'match') return;
  const code = id === 'malformed' ? 'KA_SHARE_OPERATION_ID_CORRUPT'
    : intent === 'malformed' ? 'KA_PROMOTE_OPERATION_INTENT_CORRUPT' : 'KA_SHARE_OPERATION_ID_CONFLICT';
  const error = Object.assign(
    new Error(`Promote claim readback ${outcome} (id=${id}, intent=${intent})`),
    { code, readback: { outcome, id, intent } },
  );
  // Malformed literals previously threw before withdrawal. Leave the records
  // intact in that case. A mismatch withdraws only the two quads we wrote.
  return { error, withdraw: outcome !== 'corrupt' };
}
