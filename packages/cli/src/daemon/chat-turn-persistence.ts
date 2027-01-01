import type { ChatMemoryManager } from '@origintrail-official/dkg-node-ui';
import type { OpenClawAttachmentRef } from './openclaw.js';

export type ChatTurnPersistenceState = 'stored' | 'failed' | 'pending';

export type ChatTurnToolCall = {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
};

export type DurableChatTurnPayload = {
  sessionId: string;
  turnId: string;
  userMessage: string;
  assistantReply: string;
  persistenceState: ChatTurnPersistenceState;
  failureReason?: string;
  toolCalls?: ChatTurnToolCall[];
  attachmentRefs?: OpenClawAttachmentRef[];
};

export type DurableChatTurnOutcome = {
  kind: 'created' | 'duplicate' | 'transitioned';
  sessionId: string;
  turnId: string;
};

/**
 * Required storage contract for the daemon's durable-turn state machine.
 *
 * A turn is identified by `(sessionId, turnId)`, not by `turnId` alone: a turn id
 * is only unique inside its session, so the same id in two sessions is two
 * turns. The store has to keep their durable state apart, both the state
 * `getChatTurnPersistenceState` reports and the turn a
 * `recordChatTurnPersistenceTransition` completes, because this owner decides
 * duplicate / transition / create from that state alone. `ChatMemoryManager`
 * does, by writing each new turn under a subject scoped to its session, and by
 * reporting no state for a turn subject written before that scheme which two
 * sessions share: a report for such a turn is created, never dropped as a
 * duplicate of the other session's.
 */
export type DurableChatTurnStore = Pick<
  ChatMemoryManager,
  | 'getChatTurnPersistenceState'
  | 'recordChatTurnPersistenceTransition'
  | 'storeChatExchange'
>;

// The manager registry provides one stable store per agent. Releases and
// retries in one namespace must not block an identical turn in another.
type PendingTurns = Map<string, Promise<DurableChatTurnOutcome>>;
const pendingByStore = new WeakMap<DurableChatTurnStore, PendingTurns>();

function persistenceStateRank(state: ChatTurnPersistenceState): number {
  if (state === 'stored') return 3;
  if (state === 'failed') return 2;
  return 1;
}

function persistenceKey(sessionId: string, turnId: string): string {
  return `${sessionId}\n${turnId}`;
}

async function readPersistenceState(
  memoryManager: DurableChatTurnStore,
  sessionId: string,
  turnId: string,
): Promise<ChatTurnPersistenceState | null> {
  return memoryManager.getChatTurnPersistenceState(sessionId, turnId);
}

async function persistDurableChatTurnUnlocked(args: {
  memoryManager: DurableChatTurnStore;
  payload: DurableChatTurnPayload;
  afterStored?: () => Promise<void>;
  enrichStoredTransition?: (payload: DurableChatTurnPayload) => Promise<void>;
}): Promise<DurableChatTurnOutcome> {
  const { memoryManager, payload } = args;
  let existingState: ChatTurnPersistenceState | null = null;
  try {
    existingState = await readPersistenceState(memoryManager, payload.sessionId, payload.turnId);
  } catch {
    // A state lookup is an optimization, not authority to drop a turn. Preserve
    // the existing fail-open-to-store behavior and let the write report any
    // durable storage failure to the caller.
    existingState = null;
  }

  if (
    existingState === 'stored'
    || existingState === payload.persistenceState
    || (
      existingState != null
      && persistenceStateRank(payload.persistenceState) < persistenceStateRank(existingState)
    )
  ) {
    return {
      kind: 'duplicate',
      sessionId: payload.sessionId,
      turnId: payload.turnId,
    };
  }

  if (existingState) {
    await memoryManager.recordChatTurnPersistenceTransition(
      payload.sessionId,
      payload.turnId,
      payload.persistenceState,
      {
        failureReason: payload.failureReason ?? null,
        assistantReply: payload.assistantReply,
        toolCalls: payload.toolCalls,
        attachmentRefs: payload.attachmentRefs,
      },
    );
    if (payload.persistenceState === 'stored') {
      if (args.enrichStoredTransition) {
        void Promise.resolve().then(() => args.enrichStoredTransition?.(payload))
          .catch(() => { /* best effort after a durable write */ });
      }
      await args.afterStored?.();
    }
    return {
      kind: 'transitioned',
      sessionId: payload.sessionId,
      turnId: payload.turnId,
    };
  }

  await memoryManager.storeChatExchange(
    payload.sessionId,
    payload.userMessage,
    payload.assistantReply,
    payload.toolCalls,
    {
      turnId: payload.turnId,
      attachmentRefs: payload.attachmentRefs,
      persistenceState: payload.persistenceState,
      failureReason: payload.failureReason,
    },
  );
  if (payload.persistenceState === 'stored') await args.afterStored?.();
  return {
    kind: 'created',
    sessionId: payload.sessionId,
    turnId: payload.turnId,
  };
}

/**
 * One daemon-wide owner for durable local-agent turn idempotency.
 *
 * The promise chain serializes the complete read/transition/write sequence for
 * one `(store, sessionId, turnId)` while allowing unrelated turns to persist in
 * parallel. Every queued reporter re-reads durable state after its predecessor
 * settles, so duplicate suppression and upward state transitions are atomic at
 * the route layer shared by Hermes, Prime Agent, and future local agents.
 */
export async function persistDurableChatTurn(args: {
  memoryManager: DurableChatTurnStore;
  payload: DurableChatTurnPayload;
  afterStored?: () => Promise<void>;
  enrichStoredTransition?: (payload: DurableChatTurnPayload) => Promise<void>;
}): Promise<DurableChatTurnOutcome> {
  const key = persistenceKey(args.payload.sessionId, args.payload.turnId);
  let inflight = pendingByStore.get(args.memoryManager);
  if (!inflight) {
    inflight = new Map();
    pendingByStore.set(args.memoryManager, inflight);
  }
  const previous = inflight.get(key);
  const operation = (previous
    ? previous.then(() => undefined, () => undefined)
    : Promise.resolve()
  ).then(() => persistDurableChatTurnUnlocked(args));
  inflight.set(key, operation);
  try {
    return await operation;
  } finally {
    if (inflight.get(key) === operation) {
      inflight.delete(key);
    }
  }
}
