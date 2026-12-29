// SPDX-License-Identifier: Apache-2.0

/**
 * Retention of the SWM copies a core persists when it signs a StorageACK.
 *
 * A StorageACK attests that the core stored the data, and the finality gate
 * promises the Knowledge Asset (at that assertion version) reaches the core's
 * VM once the chain finalizes it. The ordinary SWM TTL must therefore not
 * delete such a copy while it is still owed. Retention covers only copies in
 * the node-local signed-ACK ledger (`STORAGE_ACK_LEDGER_GRAPH`): copies this
 * core actually signed, plus copies it stored before it kept a ledger
 * (grandfathered once, on a core). Declined requests, gossip-chosen
 * `storage-ack-` ids and SWM-synced copies are never in the ledger.
 *
 * A ledgered copy stays exempt from the TTL until one of:
 *   - its Knowledge Asset is confirmed in the namespace's VM at this version
 *     or later (twin retirement then removes the copy),
 *   - the promotion audit proved twice, past the TTL, that the chain does not
 *     have it (`storageAckUnregisteredAt`), or
 *   - it is older than the hard ceiling, its record names no target on chain,
 *     and it was never seen registered there.
 *
 * Age alone never ends the retention of a copy whose target on chain is known:
 * the chain can be asked about it, and deleting it before there is an answer
 * would turn a stalled promotion into data loss for an ACK this core signed.
 * The same holds for a copy seen registered (`storageAckRegisteredAt`) but not
 * promoted. The ceiling is for copies from before the ledger, whose record has
 * no target.
 *
 * ACK signatures carry no chain deadline and do not bind the kaId, so the
 * "never registered" stamp is conservative evidence, not proof: a publisher
 * could still submit the ACKs later, or register the same root under another
 * kaId. Reference publishers do neither.
 */

import {
  STORAGE_ACK_LEDGER_GRAPH,
  STORAGE_ACK_LEDGER_PREDICATES as LEDGER,
} from '@origintrail-official/dkg-publisher';

/** `dkg:shareOperationId` prefix of every StorageACK-persisted operation. */
export const STORAGE_ACK_SHARE_OPERATION_ID_PREFIX = 'storage-ack-';

const DKG = 'http://dkg.io/ontology/';

/**
 * In the ledger, on an expired share from before 10.0.7 that the cleanup leaves
 * in place, because nothing here tells whether its asset was published (see
 * swm-expiry.ts). The mark keeps the cleanup from listing it in every run.
 */
export const SWM_EXPIRY_KEPT_AT = `${DKG}swmExpiryKeptAt`;
const XSD_DATE_TIME = 'http://www.w3.org/2001/XMLSchema#dateTime';

interface RetentionConditionInput {
  readonly rootMetaGraph: string;
  readonly opVar: string;
  readonly suffix: string;
}

// The version comparison sits at the NOT EXISTS group level, not inside its
// GRAPH block: Blazegraph does not substitute the outer `?version` into a
// FILTER nested one group deeper, and would then never treat a copy as promoted.
function ledgeredAndOwed(input: RetentionConditionInput): string {
  const { rootMetaGraph, opVar, suffix } = input;
  const ka = `?storageAckKa${suffix}`;
  const version = `?storageAckVersion${suffix}`;
  return `GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> {
      ${opVar} <${LEDGER.signedAt}> ?storageAckSignedAt${suffix} ;
        <${LEDGER.kaUal}> ${ka} ;
        <${LEDGER.assertionVersion}> ${version} .
      FILTER NOT EXISTS { ${opVar} <${LEDGER.unregisteredAt}> ?storageAckUnregisteredAt${suffix} }
      FILTER NOT EXISTS { ${opVar} <${LEDGER.supersededAt}> ?storageAckSupersededAt${suffix} }
    }
    FILTER NOT EXISTS {
      GRAPH <${rootMetaGraph}> {
        ${ka} <${DKG}status> "confirmed" ;
          <${DKG}assertionVersion> ?storageAckConfirmedVersion${suffix} .
      }
      FILTER(?storageAckConfirmedVersion${suffix} >= ${version})
    }`;
}

/**
 * SPARQL group-body conditions that hold when `?<opVar>` is a ledgered copy
 * still owed to VM whose target on chain is known, or that was seen registered
 * there: retained with no ceiling. A known target counts only on a node that
 * asks the chain about its copies: nothing else finds that a publish never
 * landed. Callers splice them into the group that binds (or, inside EXISTS,
 * substitutes) the variable. Plain row patterns only: no aggregates.
 */
export function storageAckRetainedAtAnyAge(input: RetentionConditionInput & Readonly<{ asksTheChain: boolean }>): string {
  return `${ledgeredAndOwed(input)}
    GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> {
      ${input.opVar} ${input.asksTheChain ? `<${LEDGER.contextGraphId}>|` : ''}<${LEDGER.registeredAt}> ?storageAckOnChain${input.suffix}
    }`;
}

/**
 * Conditions that hold when `?<opVar>` (published at `?<tsVar>`, bound by the
 * caller) is a ledgered copy still owed to VM and younger than the ceiling.
 */
export function storageAckRetainedByAge(input: RetentionConditionInput & Readonly<{
  tsVar: string;
  retentionCutoffIso: string;
}>): string {
  return `${ledgeredAndOwed(input)}
    FILTER(${input.tsVar} >= "${input.retentionCutoffIso}"^^<${XSD_DATE_TIME}>)`;
}

/**
 * Fail-safe used only while a core has not finished grandfathering its
 * pre-ledger copies: every `storage-ack-` operation is kept, however old, as
 * nothing tells yet which of them this core signed.
 */
export function storageAckRetainedByPrefix(input: Readonly<{
  metaGraph: string;
  opVar: string;
  suffix: string;
}>): string {
  return `GRAPH <${input.metaGraph}> {
      ${input.opVar} <${DKG}shareOperationId> ?storageAckPrefixOpId${input.suffix} .
      FILTER(STRSTARTS(STR(?storageAckPrefixOpId${input.suffix}), "${STORAGE_ACK_SHARE_OPERATION_ID_PREFIX}"))
    }`;
}

/**
 * The TTL-cleanup exclusion for StorageACK copies: one `FILTER NOT EXISTS` per
 * way a copy can be retained (seen on chain, or its target there is known;
 * younger than the ceiling; left in place by an earlier cleanup; and, until the
 * ledger is ready, the pre-ledger prefix fail-safe). `binding` is
 * spliced into each so it binds `opVar`/`tsVar` there (empty when the outer
 * group binds them). Every block gets its own variable suffix derived from
 * `suffix`, so blocks never share a variable by accident.
 */
export function storageAckNotRetainedFilters(input: Readonly<{
  rootMetaGraph: string;
  metaGraph: string;
  binding: string;
  opVar: string;
  tsVar: string;
  retentionCutoffIso: string;
  suffix: string;
  ledgerReady: boolean;
  /** Whether this node asks the chain what became of its copies. */
  asksTheChain: boolean;
}>): string {
  const { rootMetaGraph, metaGraph, opVar, tsVar, retentionCutoffIso, suffix } = input;
  return [
    storageAckRetainedAtAnyAge({ rootMetaGraph, opVar, suffix: `${suffix}OnChain`, asksTheChain: input.asksTheChain }),
    storageAckRetainedByAge({ rootMetaGraph, opVar, tsVar, retentionCutoffIso, suffix: `${suffix}Age` }),
    `GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> { ${opVar} <${SWM_EXPIRY_KEPT_AT}> ?swmExpiryKeptAt${suffix} }`,
    ...(input.ledgerReady ? [] : [storageAckRetainedByPrefix({
      metaGraph,
      opVar,
      suffix: `${suffix}Prefix`,
    })]),
  ].map((retained) => `FILTER NOT EXISTS { ${input.binding}
    ${retained} }`).join('\n');
}

/**
 * One store-side INSERT that grandfathers every `storage-ack-` copy stored
 * before `throughIso` (and, after a node ran a version without the ledger,
 * after `sinceIso`) into the ledger. Idempotent (skips ledgered copies) and
 * bounded, so copies persisted later without a signature never qualify.
 */
export function storageAckGrandfatherUpdate(throughIso: string, sinceIso?: string): string {
  return `INSERT {
    GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> {
      ?op <${LEDGER.signedAt}> ?ts ;
        <${LEDGER.namespace}> ?namespace ;
        <${LEDGER.metaGraph}> ?meta ;
        <${LEDGER.kaUal}> ?ka ;
        <${LEDGER.assertionVersion}> ?version ;
        <${LEDGER.operation}> ?operation ;
        <${LEDGER.grandfathered}> true .
      ?op <${LEDGER.subGraphName}> ?subGraph .
    }
  } WHERE {
    GRAPH ?meta {
      ?op <${DKG}shareOperationId> ?opId ;
        <${DKG}contextGraphId> ?namespace ;
        <${DKG}kaUal> ?ka ;
        <${DKG}assertionVersion> ?version ;
        <${DKG}publishedAt> ?ts .
      OPTIONAL { ?op <${DKG}subGraphName> ?subGraph }
      FILTER(STRSTARTS(STR(?opId), "${STORAGE_ACK_SHARE_OPERATION_ID_PREFIX}"))
      FILTER(?ts < "${throughIso}"^^<${XSD_DATE_TIME}>)${sinceIso === undefined ? '' : `
      FILTER(?ts >= "${sinceIso}"^^<${XSD_DATE_TIME}>)`}
    }
    FILTER(STRENDS(STR(?meta), "/_shared_memory_meta"))
    FILTER NOT EXISTS { GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> { ?op <${LEDGER.signedAt}> ?signedAt } }
    BIND(IF(?version > 1, "update", "publish") AS ?operation)
  }`;
}
