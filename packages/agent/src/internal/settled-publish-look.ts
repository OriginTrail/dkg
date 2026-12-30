// SPDX-License-Identifier: Apache-2.0
import type { OnChainPublishResult } from '@origintrail-official/dkg-chain';
import { ConfirmedCatalogObligationErrorV1 } from '../confirmed-catalog-obligation-error.js';
import type { DKGAgent } from '../dkg-agent.js';
import { forgetRecord, keepAnew, openKeyOf, type UnconfirmedPublish } from '../late-publish-store.js';

/** What is left to do about a kept transaction that new content no longer waits for. One that it waits for has no such state. */
export type ReleasedState =
  /** It can still be mined, or its proof is missing: the chain is asked about it again. */
  | 'retry'
  /** The same, but no node has known it for a quarter of an hour: a share doesn't wait for it either. */
  | 'unknown'
  /** It failed, or no node has known it for a week: nobody asks about it again. */
  | 'forgettable'
  /** It is mined, but a newer version has replaced what it published: nothing of it is recorded any more, whatever is missing here. */
  | 'replaced';

/** Nothing of the transaction can be recorded any more: it only waits to be forgotten. */
export const isOver = (state: ReleasedState | undefined): boolean => state === 'forgettable' || state === 'replaced';

/** What became of a kept transaction. */
export type Settlement =
  | { readonly state: 'recorded'; readonly publish: OnChainPublishResult }
  | { readonly state: 'pending'; readonly retryAtMs: number }
  | { readonly state: 'confirmed-only'; readonly error: ConfirmedOnlyError }
  /** Confirmed, but the chain has a newer version, which this node does not hold yet: this one is never recorded. */
  | { readonly state: 'overtaken'; readonly newestRoot: string; readonly error: Error }
  /** Nothing to wait for: never mined, or a newer version has replaced this one. */
  | { readonly state: 'gone'; readonly left: ReleasedState };

/** The transaction is confirmed, and its content is not recorded as published yet. */
export type ConfirmedOnlyError = Error & { readonly confirmedOnly: true };

type Runtime = { readonly released: Map<string, ReleasedState>; storeIsEmpty: boolean };

interface Finds {
  /** By {@link openKeyOf}: another object each time that someone finds the transaction open. */
  readonly lastOpen: Map<string, object>;
  /** The questions of {@link askAndNote} that are not answered yet, and whether the chain is known to have that transaction. */
  readonly asked: Set<{ readonly key: string; isMined: boolean }>;
  /** By asset: how often one of its transactions was found open or mined. Stays until the next start, for whoever still watches. */
  readonly ofAsset: Map<string, number>;
}
const findsByRuntime = new WeakMap<Runtime, Finds>();
function findsOf(runtime: Runtime): Finds {
  const finds = findsByRuntime.get(runtime) ?? { lastOpen: new Map(), asked: new Set(), ofAsset: new Map() };
  findsByRuntime.set(runtime, finds);
  return finds;
}

const countFind = ({ ofAsset }: Finds, { request: { kaUal } }: UnconfirmedPublish): void => { ofAsset.set(kaUal, (ofAsset.get(kaUal) ?? 0) + 1); };

/** The chain has the transaction, or a node still waits to mine it. */
function markOpen(runtime: Runtime, record: UnconfirmedPublish): void {
  const finds = findsOf(runtime);
  finds.lastOpen.set(openKeyOf(record), {});
  countFind(finds, record);
}

/** Whether the chain has the transaction and someone is at work to record what it published. They note what comes of it. */
export const isBeingRecorded = (runtime: Runtime, record: UnconfirmedPublish): boolean => (
  [...findsOf(runtime).asked].some(({ key, isMined }) => isMined && key === openKeyOf(record)));

/**
 * For whoever reads more after a look: the result says whether nobody has found a transaction of the asset open or mined
 * since, also one that is no longer kept. Those of other assets don't count: a busy node finds them all the time.
 */
export function watchAsset(runtime: Runtime, kaUal: string): () => boolean {
  const { ofAsset } = findsOf(runtime);
  const before = ofAsset.get(kaUal);
  return () => ofAsset.get(kaUal) === before;
}

/**
 * To be called before the chain is asked about a transaction. An answer that it is gone counts for as long as the result
 * says so: until someone else has found it open. That can be the newer answer, also when it was there first.
 */
export function watchOpen(runtime: Runtime, record: UnconfirmedPublish): () => boolean {
  const { lastOpen } = findsOf(runtime);
  const key = openKeyOf(record);
  const before = lastOpen.get(key) ?? {};
  lastOpen.set(key, before); // So that one which is dropped meanwhile differs too.
  return () => lastOpen.get(key) === before;
}

/** What is left to do about the transaction, if new content no longer waits for it. */
function leftOf(settlement: Settlement): ReleasedState | undefined {
  switch (settlement.state) {
    case 'gone': return settlement.left;
    case 'pending': return settlement.retryAtMs <= Date.now() ? 'retry' : undefined;
    case 'recorded': case 'confirmed-only': case 'overtaken': return undefined;
    default: return settlement satisfies never;
  }
}

/** How many questions about each kept transaction wait for their answer, by {@link openKeyOf}. */
const askedByRuntime = new WeakMap<Runtime, Map<string, number>>();

/** Whether an answer about the transaction is still to come. It can find one open that counts as over by now. */
export const isAsked = (runtime: Runtime, record: UnconfirmedPublish): boolean => askedByRuntime.get(runtime)?.has(openKeyOf(record)) ?? false;

/** Do `ask`, a question to the chain about the transaction and what is noted of its answer: until it ends, {@link isAsked} is true. */
export async function whileAsked<T>(runtime: Runtime, record: UnconfirmedPublish, ask: () => Promise<T>): Promise<T> {
  const asked = askedByRuntime.get(runtime) ?? new Map<string, number>();
  askedByRuntime.set(runtime, asked);
  const key = openKeyOf(record);
  asked.set(key, (asked.get(key) ?? 0) + 1);
  try {
    return await ask();
  } finally {
    const others = asked.get(key)! - 1;
    if (others > 0) asked.set(key, others);
    else asked.delete(key);
  }
}

/**
 * Ask what became of a kept transaction, and note what is left to do about it. The timer and whoever replaces the
 * content can ask at the same time, and the older answer can come last. So one that lets new content in, because the
 * transaction is gone or has been pending for long, counts only as long as {@link watchOpen} says. Else the chain is asked
 * again. One that keeps new content waiting always counts.
 *
 * `ask` calls `onMined` once the chain has the transaction. When something fails after that, there is no answer, but the
 * transaction is not over: its asset, or only the catalog update of that, is still to be recorded.
 */
export async function askAndNote(
  store: DKGAgent['store'], runtime: Runtime, record: UnconfirmedPublish, ask: (onMined: () => void) => Promise<Settlement>,
): Promise<{ readonly answer: Settlement; readonly state: ReleasedState | undefined }> {
  const finds = findsOf(runtime);
  for (;;) {
    const stillCounts = watchOpen(runtime, record);
    const question = { key: openKeyOf(record), isMined: false };
    finds.asked.add(question);
    try {
      const answer = await ask(() => { question.isMined = true; countFind(finds, record); }).catch(async (error: unknown) => {
        // One that a newer version has replaced stays so, unless the asset has just been recorded with it.
        const isReplaced = runtime.released.get(question.key) === 'replaced' && !(error instanceof ConfirmedCatalogObligationErrorV1);
        if (question.isMined && !isReplaced) {
          markOpen(runtime, record);
          await noteState(store, runtime, record, undefined).catch(() => undefined); // Also when the store fails, it counts as kept.
        }
        throw error;
      });
      const state = leftOf(answer);
      if (state !== undefined && !stillCounts()) continue;
      if (answer.state !== 'gone') markOpen(runtime, record);
      await noteState(store, runtime, record, state, answer.state === 'recorded');
      return { answer, state };
    } finally {
      finds.asked.delete(question);
    }
  }
}

/** The transaction is mined, and new content no longer waits for it. Its clean-up may have deleted it. */
export function noteMined(store: DKGAgent['store'], runtime: Runtime, record: UnconfirmedPublish): Promise<void> {
  markOpen(runtime, record);
  return noteState(store, runtime, record, 'retry');
}

/** Only the transactions with these keys are kept: drop the notes about others, except that one was over, see {@link noteState}. */
export function dropNotes(runtime: Runtime, kept: ReadonlySet<string>): void {
  for (const [key, state] of runtime.released) if (!kept.has(key) && !isOver(state)) runtime.released.delete(key);
  const { lastOpen } = findsOf(runtime);
  for (const key of lastOpen.keys()) if (!kept.has(key)) lastOpen.delete(key);
}

/**
 * What the last answer of the chain means for a kept transaction; no `state` when new content waits for it. One that is
 * not over after all is kept anew, because its clean-up can be deleting it: this comes after that. Not when the asset is
 * recorded with it.
 *
 * Whoever has read the record can hear that long after it is deleted. So that one was over stays noted until the next
 * start: one short entry for each transaction that failed or was replaced.
 */
export async function noteState(
  store: DKGAgent['store'], runtime: Runtime, record: UnconfirmedPublish, state: ReleasedState | undefined, isRecorded = false,
): Promise<void> {
  const key = openKeyOf(record);
  const wasOver = isOver(runtime.released.get(key));
  if (state === undefined) runtime.released.delete(key);
  else runtime.released.set(key, state);
  if (!wasOver || isOver(state) || isRecorded) return;
  runtime.storeIsEmpty = false; // First: when the store fails, the timer has to come back to it.
  await keepAnew(store, record);
}

/**
 * New content no longer waits for this transaction, so another one may have published the asset: record that version.
 * A transaction that is over is forgotten only after that: until then, whoever replaces the content finds it, and waits.
 * Its `state` is read only then: the look can wait long for its turn and for the chain, and the transaction can be mined
 * after all. When the chain or the store fails, or `signal` ends this because the node stops, the timer comes back to it.
 */
export async function recordElsewhereThenForget(
  agent: DKGAgent, record: UnconfirmedPublish, state: () => ReleasedState | undefined, signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  // Whichever version is confirmed here, if any: the transaction says nothing about that.
  const isDone = await agent.recordVersionConfirmed({ contextGraphId: record.request.contextGraphId, ual: record.request.kaUal });
  if (!isDone) return;
  const isStillOver = () => isOver(state());
  if (isStillOver()) await forgetRecord(agent.store, record, isStillOver);
}
