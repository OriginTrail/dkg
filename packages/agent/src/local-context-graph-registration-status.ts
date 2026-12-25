// SPDX-License-Identifier: Apache-2.0

import {
  DKG_ONTOLOGY,
  contextGraphMetaGraphUri,
} from '@origintrail-official/dkg-core';
import type { SentContextGraphRegistration } from '@origintrail-official/dkg-chain';
import {
  tryUpdateWithTouchedGraphs,
  type Quad,
  type TripleStore,
} from '@origintrail-official/dkg-storage';

export type LocalContextGraphRegistrationStatus =
  | 'unregistered'
  | 'pending'
  | 'registered';

/** Only one registration of a graph runs at a time: a second one could pay again. */
export function requireNoRunningRegistration(running: ReadonlySet<string>, contextGraphId: string): void {
  if (running.has(contextGraphId)) throw new Error(`Context graph "${contextGraphId}" registration is already in flight`);
}

/**
 * Mark a graph's registration as running, then read its status once more. False when another
 * registration ran and ended since the caller read the status: it may have sent a transaction, so
 * the caller begins again with the status that it left. `end` has taken the mark away then, as
 * after a failed read.
 */
export async function beginContextGraphRegistration(
  running: Set<string>,
  contextGraphId: string,
  readStatus: () => Promise<LocalContextGraphRegistrationStatus | null>,
  end: () => void,
): Promise<boolean> {
  running.add(contextGraphId);
  let begun = false;
  try {
    const status = await readStatus();
    begun = status !== 'pending' && status !== 'registered';
  } finally {
    if (!begun) end();
  }
  return begun;
}

/** The transaction of a registration that is pending here, and the chain it was sent to. */
export interface SentRegistrationRecord extends SentContextGraphRegistration {
  readonly chainId: string;
}

/** Node-local: `urn:dkg:local:*` graphs are never served or synced. */
const SENT_REGISTRATIONS_GRAPH = 'urn:dkg:local:sent-registrations';
const SENT_REGISTRATION = `${SENT_REGISTRATIONS_GRAPH}:transaction`;

/**
 * Take the pending mark away, because `sent` can't be mined any more. Runs like a registration, one
 * at a time per graph, and looks again first: another call may have been faster and have sent a new
 * transaction by now, whose mark stays.
 */
export async function endPendingContextGraphRegistration(
  running: Set<string>,
  contextGraphId: string,
  sent: SentRegistrationRecord,
  statuses: Pick<LocalContextGraphRegistrationStatusStore, 'readSent' | 'set'>,
  storeStep: <T>(step: () => Promise<T>) => Promise<T>,
  end: () => void,
): Promise<void> {
  requireNoRunningRegistration(running, contextGraphId);
  running.add(contextGraphId);
  try {
    const pending = await storeStep(() => statuses.readSent(contextGraphId));
    if (pending?.txHash === sent.txHash) await storeStep(() => statuses.set(contextGraphId, 'unregistered'));
  } finally {
    end();
  }
}

export interface LocalContextGraphRegistrationStatusStoreOptions {
  readonly store: TripleStore;
  readonly markProjectionDirty: (contextGraphId: string) => void;
}

function stripRegistrationStatusLiteral(value: string): string {
  return value.replace(/^"|"(?:\^\^<[^>]+>|@[A-Za-z0-9-]+)?$/gu, '');
}

function onlySentRecord(objects: readonly string[]): SentRegistrationRecord | undefined {
  if (objects.length !== 1) return undefined;
  return JSON.parse(Buffer.from(stripRegistrationStatusLiteral(objects[0]!), 'base64url').toString('utf8')) as SentRegistrationRecord;
}

/**
 * One storage boundary for the registration-status state machine.
 *
 * Atomic stores replace the value in one UPDATE. Compatibility stores install
 * and flush the new fence before retiring prior values, so interruption can
 * leave an explicit multi-value `pending` state but never a local-first gap.
 *
 * The record of the sent transaction belongs to one `pending` mark: every change
 * of the status takes it away, so it never speaks for a later registration.
 */
export class LocalContextGraphRegistrationStatusStore {
  readonly #store: TripleStore;
  readonly #markProjectionDirty: (contextGraphId: string) => void;

  constructor(options: LocalContextGraphRegistrationStatusStoreOptions) {
    this.#store = options.store;
    this.#markProjectionDirty = options.markProjectionDirty;
  }

  async read(contextGraphId: string): Promise<LocalContextGraphRegistrationStatus | null> {
    const graph = contextGraphMetaGraphUri(contextGraphId);
    const subject = `did:dkg:context-graph:${contextGraphId}`;
    const result = await this.#store.query(
      `SELECT ?status WHERE { GRAPH <${graph}> { <${subject}> <${DKG_ONTOLOGY.DKG_REGISTRATION_STATUS}> ?status } }`,
      { source: 'agent.contextGraph.registrationStatus' },
    );
    if (result.type !== 'bindings') return null;
    const statuses = new Set(result.bindings
      .map((binding) => binding['status'])
      .filter((status): status is string => status !== undefined)
      .map(stripRegistrationStatusLiteral));
    if (statuses.size !== 1) return statuses.size > 1 ? 'pending' : null;
    const status = [...statuses][0];
    return status === 'registered' || status === 'unregistered' || status === 'pending'
      ? status
      : null;
  }

  /** The record of the pending registration, or undefined when there is none, as after an earlier version. */
  async readSent(contextGraphId: string): Promise<SentRegistrationRecord | undefined> {
    return onlySentRecord(await this.#sentObjects(contextGraphId));
  }

  /**
   * Keep the transaction of the running registration, before it is sent. A registration can sign
   * twice, after a first one that reverted. Then the higher nonce stays: once it is used, both are.
   */
  async keepSent(contextGraphId: string, sent: SentRegistrationRecord): Promise<void> {
    const previous = await this.#sentObjects(contextGraphId);
    if ((onlySentRecord(previous)?.nonce ?? -1) > sent.nonce) return;
    const record = this.#sentQuad(contextGraphId, `"${Buffer.from(JSON.stringify(sent), 'utf8').toString('base64url')}"`);
    // Between the two writes there are two records, which count as none.
    await this.#store.insert([record], { source: 'agent.contextGraph.sentRegistration.keep' });
    const outdated = previous.filter((object) => object !== record.object);
    if (outdated.length > 0) await this.#store.delete(outdated.map((object) => ({ ...record, object })));
    await this.#store.flush?.();
  }

  async #sentObjects(contextGraphId: string): Promise<string[]> {
    const { subject, predicate, graph } = this.#sentQuad(contextGraphId, '');
    const result = await this.#store.query(
      `SELECT ?sent WHERE { GRAPH <${graph}> { <${subject}> <${predicate}> ?sent } }`,
      { source: 'agent.contextGraph.sentRegistration' },
    );
    return result.type === 'bindings' ? result.bindings.flatMap((row) => row['sent'] === undefined ? [] : [row['sent']]) : [];
  }

  #sentQuad(contextGraphId: string, object: string): Quad {
    return { subject: `did:dkg:context-graph:${contextGraphId}`, predicate: SENT_REGISTRATION, object, graph: SENT_REGISTRATIONS_GRAPH };
  }

  async set(
    contextGraphId: string,
    status: LocalContextGraphRegistrationStatus,
  ): Promise<void> {
    const graph = contextGraphMetaGraphUri(contextGraphId);
    const subject = `did:dkg:context-graph:${contextGraphId}`;
    const statusQuad: Quad = {
      subject,
      predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS,
      object: `"${status}"`,
      graph,
    };
    const updatedAtomically = await tryUpdateWithTouchedGraphs(
      this.#store,
      `DELETE {
        GRAPH <${graph}> {
          <${subject}> <${DKG_ONTOLOGY.DKG_REGISTRATION_STATUS}> ?previousStatus
        }
        GRAPH <${SENT_REGISTRATIONS_GRAPH}> { <${subject}> <${SENT_REGISTRATION}> ?sent }
      }
      INSERT {
        GRAPH <${graph}> {
          <${subject}> <${DKG_ONTOLOGY.DKG_REGISTRATION_STATUS}> "${status}"
        }
      }
      WHERE {
        OPTIONAL {
          GRAPH <${graph}> {
            <${subject}> <${DKG_ONTOLOGY.DKG_REGISTRATION_STATUS}> ?previousStatus
          }
        }
        OPTIONAL { GRAPH <${SENT_REGISTRATIONS_GRAPH}> { <${subject}> <${SENT_REGISTRATION}> ?sent } }
      }`,
      [graph, SENT_REGISTRATIONS_GRAPH],
      { source: 'agent.contextGraph.registrationStatus.persist', writtenGraphs: [graph, SENT_REGISTRATIONS_GRAPH] },
    );
    if (!updatedAtomically) {
      const previousResult = await this.#store.query(
        `SELECT ?status WHERE {
          GRAPH <${graph}> {
            <${subject}> <${DKG_ONTOLOGY.DKG_REGISTRATION_STATUS}> ?status
          }
        }`,
        { source: 'agent.contextGraph.registrationStatus.previous' },
      );
      const previousQuads = previousResult.type === 'bindings'
        ? previousResult.bindings
          .map((binding) => binding['status'])
          .filter((object): object is string => (
            object !== undefined && object !== statusQuad.object
          ))
          .map((object): Quad => ({ ...statusQuad, object }))
        : [];
      previousQuads.push(...(await this.#sentObjects(contextGraphId)).map((object) => this.#sentQuad(contextGraphId, object)));
      await this.#store.insert([statusQuad], {
        source: 'agent.contextGraph.registrationStatus.install',
      });
      this.#markProjectionDirty(contextGraphId);
      await this.#store.flush?.();
      if (previousQuads.length > 0) {
        await this.#store.delete(previousQuads, {
          source: 'agent.contextGraph.registrationStatus.retirePrevious',
        });
      }
    }
    this.#markProjectionDirty(contextGraphId);
    await this.#store.flush?.();
  }
}
