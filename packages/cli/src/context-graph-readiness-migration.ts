import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import { CONTEXT_GRAPH_READINESS_VERSION } from './context-graph-readiness-policy.js';
import { readContextGraphReadiness, writeContextGraphReadiness, type ContextGraphReadinessStore } from './context-graph-readiness.js';

const systemContextGraphs = new Set<string>(Object.values(SYSTEM_CONTEXT_GRAPHS));

/**
 * Deadline (ms) for confirming one legacy row during the readiness migration.
 *
 * The migration runs before the daemon API opens, and confirming a row can wait
 * on chain reads: a reverse name-hash scan for a row without an on-chain id,
 * and a finalized authority read queued on the agent's shared single-slot
 * authority coordinator. A row that misses the deadline fails closed exactly
 * like a row whose metadata could not be confirmed.
 */
export const CONTEXT_GRAPH_READINESS_MIGRATION_ROW_TIMEOUT_MS = 8_000;

/**
 * Wall-clock budget (ms) for every confirmation in one migration pass. Rows
 * still waiting when it is spent fail closed without any lookup, so the pass
 * stays bounded however many legacy rows a node holds.
 */
export const CONTEXT_GRAPH_READINESS_MIGRATION_BUDGET_MS = 30_000;

interface LegacyReadinessRowState {
  subscribed?: boolean;
  coreHosted?: boolean;
  synced?: boolean;
  sharedMemorySynced?: boolean;
}

/**
 * Whether this node holds the graph as a member subscription or a Core hosting
 * obligation. Anything else is a catalogue row: discovered from the store or
 * the chain, or a durable intent the node left dormant.
 */
function hasActiveContextGraphIntent<T extends LegacyReadinessRowState>(
  row: T | undefined,
): row is T {
  return row?.subscribed === true || row?.coreHosted === true;
}

type LegacyReadinessVerdict =
  | { kind: 'preserve'; reason: 'locally curated' | 'confirmed public' }
  | { kind: 'reset'; authoritativePrivateMeta: boolean };

/** A confirmation that did not finish inside its deadline or the pass budget. */
const CONFIRMATION_DEADLINE_MISSED = Symbol('context-graph-readiness-confirmation-deadline');

/**
 * Race `task` against a deadline. On expiry the task's signal is aborted and
 * the task is abandoned rather than awaited, so an operation that ignores the
 * signal still cannot hold the caller past the deadline.
 */
async function withConfirmationDeadline<T>(
  timeoutMs: number,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T | typeof CONFIRMATION_DEADLINE_MISSED> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof CONFIRMATION_DEADLINE_MISSED>((resolve) => {
    timer = setTimeout(() => {
      // Settle the race before aborting, so the task's abort rejection cannot
      // win it.
      resolve(CONFIRMATION_DEADLINE_MISSED);
      controller.abort(new DOMException(
        `context-graph readiness confirmation exceeded ${timeoutMs}ms`,
        'TimeoutError',
      ));
    }, timeoutMs);
  });
  const work = task(controller.signal);
  // An abandoned task may still reject after the deadline.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Decide whether one legacy row's persisted readiness bits may be kept.
 *
 * Every lookup takes `signal`, and none starts once it has aborted. The
 * migration's deadline therefore also covers the chain work behind these
 * calls: the reverse name-hash scan and the finalized authority read.
 */
async function classifyLegacyContextGraphReadiness(
  agent: DKGAgent,
  contextGraphId: string,
  signal: AbortSignal,
): Promise<LegacyReadinessVerdict> {
  // A locally curated graph is authoritative on this node, so its existing
  // flags can seed provenance. Remote membership proves authorization, not
  // that either data plane completed cleanly, and therefore cannot preserve
  // legacy readiness bits.
  const locallyCurated = typeof agent.isCuratorOf === 'function'
    ? await agent.isCuratorOf(contextGraphId, { signal }).catch(() => false)
    : false;
  if (locallyCurated) return { kind: 'preserve', reason: 'locally curated' };

  signal.throwIfAborted();
  const hasConfirmedMeta = await agent.hasConfirmedMetaState(contextGraphId, { signal })
    .catch(() => false);
  signal.throwIfAborted();
  const locallyPrivate = hasConfirmedMeta
    ? await agent.isPrivateContextGraph(contextGraphId, { signal }).catch(() => true)
    : true;
  // Only a confirmed, locally public graph can still be preserved, so only it
  // needs the on-chain policy.
  if (!hasConfirmedMeta || locallyPrivate) {
    return { kind: 'reset', authoritativePrivateMeta: hasConfirmedMeta && locallyPrivate };
  }

  signal.throwIfAborted();
  const onChainPolicy = typeof agent.getContextGraphOnChainPolicy === 'function'
    ? await agent.getContextGraphOnChainPolicy(contextGraphId, { signal }).catch(() => ({}))
    : {};
  signal.throwIfAborted();
  const chainPrivate = (onChainPolicy as { accessPolicy?: number }).accessPolicy === 1;
  return chainPrivate
    ? { kind: 'reset', authoritativePrivateMeta: false }
    : { kind: 'preserve', reason: 'confirmed public' };
}

interface ReadinessMigrationInput {
  agent: DKGAgent;
  store: Partial<ContextGraphReadinessStore>;
  log: (message: string) => void;
  /** Per-row confirmation deadline; defaults to {@link CONTEXT_GRAPH_READINESS_MIGRATION_ROW_TIMEOUT_MS}. */
  rowTimeoutMs?: number;
  /** Budget for the whole pass; defaults to {@link CONTEXT_GRAPH_READINESS_MIGRATION_BUDGET_MS}. */
  budgetMs?: number;
}

function migrationPass(input: ReadinessMigrationInput) {
  const startedAt = Date.now();
  return {
    startedAt,
    budgetEndsAt: startedAt + (input.budgetMs ?? CONTEXT_GRAPH_READINESS_MIGRATION_BUDGET_MS),
    rowTimeoutMs: input.rowTimeoutMs ?? CONTEXT_GRAPH_READINESS_MIGRATION_ROW_TIMEOUT_MS,
    tally: { preserved: 0, reset: 0, missedDeadline: 0, notSynced: 0, inactive: 0 },
  };
}

/** One row transition, shared by startup and post-start activation. */
async function migrateRow(
  input: ReadinessMigrationInput,
  contextGraphId: string,
  subscription: LegacyReadinessRowState | undefined,
  pass: ReturnType<typeof migrationPass>,
  isCurrent: () => boolean,
): Promise<void> {
  const { rowTimeoutMs, budgetEndsAt, tally } = pass;
  if (!isCurrent()) return;
  if (systemContextGraphs.has(contextGraphId)) return;
  if (
    readContextGraphReadiness(input.store, contextGraphId).version
    >= CONTEXT_GRAPH_READINESS_VERSION
  ) return;

  // A catalogue row is already "not ready" at readiness version 0, so leave
  // it there and never write its subscription state. Persisting an inactive
  // row deletes its durable record (and with it this readiness row) and
  // clears its dormancy, so the next boot would re-activate it.
  if (!hasActiveContextGraphIntent(subscription)) {
    tally.inactive += 1;
    return;
  }

  // Nothing was claimed ready, so there is nothing to preserve or reset.
  if (subscription.synced !== true && subscription.sharedMemorySynced !== true) {
    writeContextGraphReadiness(input.store, contextGraphId, {
      durableVerified: false,
      sharedMemoryVerified: false,
    });
    tally.notSynced += 1;
    return;
  }

  const remainingBudgetMs = budgetEndsAt - Date.now();
  const verdict = remainingBudgetMs > 0
    ? await withConfirmationDeadline(
      Math.min(rowTimeoutMs, remainingBudgetMs),
      (signal) => classifyLegacyContextGraphReadiness(input.agent, contextGraphId, signal),
    ).catch((): LegacyReadinessVerdict => ({ kind: 'reset', authoritativePrivateMeta: false }))
    : CONFIRMATION_DEADLINE_MISSED;

  // Re-validate after the await. A row deactivated meanwhile is now a
  // catalogue row, and a proof persisted meanwhile is newer than this pass.
  if (!isCurrent()) return;
  const live = input.agent.getSubscribedContextGraphs().get(contextGraphId);
  if (!hasActiveContextGraphIntent(live)) return;
  if (
    readContextGraphReadiness(input.store, contextGraphId).version
    >= CONTEXT_GRAPH_READINESS_VERSION
  ) return;

  if (verdict !== CONFIRMATION_DEADLINE_MISSED && verdict.kind === 'preserve') {
    writeContextGraphReadiness(input.store, contextGraphId, {
      durableVerified: live.synced === true,
      sharedMemoryVerified: live.sharedMemorySynced === true,
    });
    tally.preserved += 1;
    input.log(
      `Preserved ${verdict.reason} context-graph readiness during provenance migration: ${contextGraphId}`,
    );
    return;
  }

  const authoritativePrivateMeta = verdict !== CONFIRMATION_DEADLINE_MISSED
    && verdict.authoritativePrivateMeta;
  input.agent.markContextGraphSubscriptionState(contextGraphId, {
    synced: false,
    sharedMemorySynced: false,
    metaSynced: authoritativePrivateMeta,
    pendingMeta: !authoritativePrivateMeta,
  });
  writeContextGraphReadiness(input.store, contextGraphId, {
    durableVerified: false,
    sharedMemoryVerified: false,
  });
  tally.reset += 1;
  if (verdict === CONFIRMATION_DEADLINE_MISSED) {
    tally.missedDeadline += 1;
    input.log(
      `Reset legacy context-graph readiness; ${remainingBudgetMs > 0
        ? `confirmation missed its ${Math.min(rowTimeoutMs, remainingBudgetMs)}ms deadline`
        : 'migration budget spent before confirmation'}: ${contextGraphId}`,
    );
  } else {
    input.log(`Reset legacy unproven context-graph readiness: ${contextGraphId}`);
  }
}

function reportMigration(input: ReadinessMigrationInput, pass: ReturnType<typeof migrationPass>): void {
  const { startedAt, tally } = pass;
  if (tally.preserved + tally.reset + tally.notSynced > 0) {
    input.log(
      `Context-graph readiness migration finished in ${Date.now() - startedAt}ms: `
        + `${tally.preserved} preserved, ${tally.reset} reset `
        + `(${tally.missedDeadline} past deadline), ${tally.notSynced} not synced, `
        + `${tally.inactive} inactive left unmigrated`,
    );
  }
}

/** Startup keeps one snapshot and one confirmation budget across all legacy rows. */
export async function migrateLegacyContextGraphReadiness(input: ReadinessMigrationInput): Promise<void> {
  const pass = migrationPass(input);
  const rows = [...input.agent.getSubscribedContextGraphs()];
  for (const [contextGraphId, subscription] of rows) {
    await migrateRow(input, contextGraphId, subscription, pass, () => true);
  }
  reportMigration(input, pass);
}

/** An activation reads and migrates only its row; retirement fences post-confirmation store access. */
export async function migrateActivatedContextGraphReadiness(input: ReadinessMigrationInput & {
  contextGraphId: string;
  isCurrent(): boolean;
}): Promise<void> {
  if (!input.isCurrent()) return;
  const pass = migrationPass(input);
  await migrateRow(input, input.contextGraphId, input.agent.getSubscribedContextGraphs().get(input.contextGraphId), pass, input.isCurrent);
  reportMigration(input, pass);
}
