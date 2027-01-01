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
import { countStatedRegistration } from './peer-stated-registration.js';

export type LocalContextGraphRegistrationStatus =
  | 'unregistered'
  | 'pending'
  | 'registered';

/**
 * The registration of a graph has begun, and how it ends is not known here yet. The code is part of
 * the HTTP answers. `retryable` says that the same call can succeed later without another step.
 */
export class ContextGraphRegistrationPendingError extends Error {
  readonly code = 'CONTEXT_GRAPH_REGISTRATION_PENDING';

  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = 'ContextGraphRegistrationPendingError';
  }
}

/** Only one registration of a graph runs at a time: a second one could pay again. */
export function requireNoRunningRegistration(running: ReadonlySet<string>, contextGraphId: string): void {
  if (running.has(contextGraphId)) throw new ContextGraphRegistrationPendingError(`Context graph "${contextGraphId}" registration is already in flight`, true);
}

/**
 * Members are changed on chain first, so not while it is open whether the graph is there. A node
 * that has learned the graph's number from the chain in the meantime can change them.
 */
export async function requireMembersChangeable(
  running: ReadonlySet<string> | undefined,
  contextGraphId: string,
  knownNumber: string | undefined,
  readStatus: () => Promise<LocalContextGraphRegistrationStatus | null>,
  /** The number under which registering again has found the graph on chain. */
  foundAs?: string,
): Promise<void> {
  if (running?.has(contextGraphId)) {
    throw new ContextGraphRegistrationPendingError(`Context graph "${contextGraphId}" is being registered on chain now. Change its members when that has ended.`, true);
  }
  if (knownNumber === undefined && await readStatus() === 'pending') {
    if (foundAs !== undefined) {
      throw new ContextGraphRegistrationPendingError(
        `Context graph "${contextGraphId}" is on chain as number ${foundAs}, so its registration does not have to be paid again. Its members ` +
        'can be changed here once this node has learned that number from the chain, which it does by itself, usually within a minute. ' +
        'Try again then.', true,
      );
    }
    throw new ContextGraphRegistrationPendingError(
      `The registration of context graph "${contextGraphId}" is still open, so its members can't be changed yet. ` +
      'Register the graph again first, then change the members.', false,
    );
  }
}

/**
 * Mark a graph's registration as running, then read its status once more. False when another
 * registration ran and ended since the caller read the status: it may have sent a transaction, so
 * the caller begins again with the status that it left. False, too, when the member list has changed
 * meanwhile. `end` has taken the mark away then, as after a failed read.
 */
export async function beginContextGraphRegistration(
  running: Set<string>,
  contextGraphId: string,
  readStatus: () => Promise<LocalContextGraphRegistrationStatus | null>,
  end: () => void,
  sameMembers: () => Promise<boolean>,
): Promise<boolean> {
  running.add(contextGraphId);
  let begun = false;
  try {
    const status = await readStatus();
    begun = status !== 'pending' && status !== 'registered' && await sameMembers();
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

/** Run a step for a pending graph like a registration: one at a time per graph. */
export async function whileRegistering<T>(running: Set<string>, contextGraphId: string, end: () => void, step: () => Promise<T>): Promise<T> {
  requireNoRunningRegistration(running, contextGraphId);
  running.add(contextGraphId);
  try {
    return await step();
  } finally {
    end();
  }
}

/**
 * Whether the graph is still pending with the nonce of `sent`, or still without a record. During a
 * lookup another call can have ended that or sent a new registration, and metadata of another node
 * can say that it is registered.
 */
export async function isStillPending(
  contextGraphId: string,
  sent: SentRegistrationRecord | undefined,
  statuses: Pick<LocalContextGraphRegistrationStatusStore, 'read' | 'readSent'>,
  storeStep: <T>(step: () => Promise<T>) => Promise<T>,
): Promise<boolean> {
  const pending = await storeStep(() => statuses.readSent(contextGraphId));
  const same = sent === undefined || pending === undefined ? pending === sent : pending.nonce === sent.nonce && sameWallet(pending, sent);
  return same && await storeStep(() => statuses.read(contextGraphId)) === 'pending';
}

/** Take the pending mark away, because nothing can be mined with the nonce of `sent` any more, unless it is another one by now. */
export async function endPendingContextGraphRegistration(
  contextGraphId: string,
  sent: SentRegistrationRecord,
  statuses: Pick<LocalContextGraphRegistrationStatusStore, 'read' | 'readSent' | 'set'>,
  storeStep: <T>(step: () => Promise<T>) => Promise<T>,
): Promise<void> {
  if (await isStillPending(contextGraphId, sent, statuses, storeStep)) await storeStep(() => statuses.set(contextGraphId, 'unregistered'));
}

export interface LocalContextGraphRegistrationStatusStoreOptions {
  readonly store: TripleStore;
  readonly markProjectionDirty: (contextGraphId: string) => void;
}

function stripRegistrationStatusLiteral(value: string): string {
  return value.replace(/^"|"(?:\^\^<[^>]+>|@[A-Za-z0-9-]+)?$/gu, '');
}

/** Nonces of two transactions can be compared only within one wallet on one chain. */
function sameWallet(a: SentRegistrationRecord, b: SentRegistrationRecord): boolean {
  return a.from.toLowerCase() === b.from.toLowerCase() && a.chainId === b.chainId;
}

function parseSentRecord(object: string): SentRegistrationRecord | undefined {
  try {
    const record = JSON.parse(Buffer.from(stripRegistrationStatusLiteral(object), 'base64url').toString('utf8')) as SentRegistrationRecord;
    const texts = [record.txHash, record.from, record.signedTx, record.chainId];
    return texts.every((text) => typeof text === 'string') && Number.isSafeInteger(record.nonce) ? record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The record that speaks for the pending registration. A node that stopped between two writes can
 * leave two: the higher nonce counts then, because once it is used, both are. A damaged record, or
 * one of another wallet beside it, leaves that open, which counts as no record.
 */
function sentRecordOf(objects: readonly string[]): SentRegistrationRecord | undefined {
  const [first, ...others] = objects.map(parseSentRecord);
  return others.reduce((newest, record) => (
    newest === undefined || record === undefined || !sameWallet(newest, record) ? undefined : record.nonce > newest.nonce ? record : newest
  ), first);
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

  /**
   * The status row can be replaced by the metadata of another node of the same owner, which doesn't
   * know of a registration that was sent from here. The record is only on this node and goes with
   * every change that this node makes. So while there is one, also a damaged one, the graph is
   * pending, unless it is registered.
   */
  async read(contextGraphId: string, signal?: AbortSignal): Promise<LocalContextGraphRegistrationStatus | null> {
    signal?.throwIfAborted();
    const graph = contextGraphMetaGraphUri(contextGraphId);
    const subject = `did:dkg:context-graph:${contextGraphId}`;
    const result = await this.#store.query(
      `SELECT ?status ?sent WHERE {
        { GRAPH <${graph}> { <${subject}> <${DKG_ONTOLOGY.DKG_REGISTRATION_STATUS}> ?status } }
        UNION
        { GRAPH <${SENT_REGISTRATIONS_GRAPH}> { <${subject}> <${SENT_REGISTRATION}> ?sent } }
      }`,
      { source: 'agent.contextGraph.registrationStatus', ...(signal ? { signal } : {}) },
    );
    signal?.throwIfAborted();
    if (result.type !== 'bindings') return null;
    const statuses = new Set(result.bindings
      .map((binding) => binding['status'])
      .filter((status): status is string => status !== undefined)
      .map(stripRegistrationStatusLiteral));
    if (statuses.size > 1) return 'pending';
    const [status] = statuses;
    if (status === 'registered') return status;
    if (result.bindings.some((binding) => binding['sent'] !== undefined)) return 'pending';
    return status === 'unregistered' || status === 'pending' ? status : null;
  }

  /** The record of the pending registration, or undefined when there is none, as after an earlier version. */
  async readSent(contextGraphId: string): Promise<SentRegistrationRecord | undefined> {
    return sentRecordOf(await this.#sentObjects(contextGraphId));
  }

  /**
   * Keep the transaction of the running registration, before it is sent. A registration can sign
   * twice, after a first one that reverted. Then the higher nonce of the wallet stays: once it is used, both are.
   */
  async keepSent(contextGraphId: string, sent: SentRegistrationRecord): Promise<void> {
    const previous = await this.#sentObjects(contextGraphId);
    const kept = sentRecordOf(previous);
    if (kept !== undefined && sameWallet(kept, sent) && kept.nonce > sent.nonce) return;
    const record = this.#sentQuad(contextGraphId, `"${Buffer.from(JSON.stringify(sent), 'utf8').toString('base64url')}"`);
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
    if (status === 'registered') await countStatedRegistration(this.#store, contextGraphId);
    await this.#store.flush?.();
  }
}
