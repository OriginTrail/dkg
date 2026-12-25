import { createWarningGate } from './warning-gate.js';
import { Logger, type OperationContext } from '@origintrail-official/dkg-core';

/** Where an unavailable read authority came from, as the agent attributes it. */
export interface ContextGraphReadAuthorityAttribution {
  readonly source: string;
  readonly reason: string;
  readonly dependency: string;
  /** The agent's classification of the reason's detail, where it gives one. */
  readonly detailCode?: string;
  /** The query named no context graph. It picks the sentence of the answer and is not logged. */
  readonly unscoped?: boolean;
  /** What came of looking for the graph owner's node. It picks the sentence of the answer and is not logged. */
  readonly ownerSearch?: string;
}

/**
 * The attribution a thrown read-authority marker carries. The agent's error is
 * recognised structurally, so each field is read defensively; a missing,
 * non-string or throwing field becomes `unknown` here and nowhere else. The
 * detail code is optional: anything but a string leaves it out.
 */
export function decodeReadAuthorityAttribution(err: unknown): ContextGraphReadAuthorityAttribution {
  const read = (key: keyof ContextGraphReadAuthorityAttribution): unknown => {
    try {
      return Reflect.get(err as object, key);
    } catch {
      return undefined;
    }
  };
  const field = (key: 'source' | 'reason' | 'dependency'): string => {
    const value = read(key);
    return typeof value === 'string' ? value : 'unknown';
  };
  const detailCode = read('detailCode');
  const ownerSearch = read('ownerSearch');
  return {
    source: field('source'),
    reason: field('reason'),
    dependency: field('dependency'),
    ...(typeof detailCode === 'string' ? { detailCode } : {}),
    ...(read('unscoped') === true ? { unscoped: true } : {}),
    ...(typeof ownerSearch === 'string' ? { ownerSearch } : {}),
  };
}

/**
 * The answer to a subscribe that got the settings signed by the graph's owner
 * neither from a connected node nor from the owner's own. It never says
 * whether the graph exists: a private one gets the same words as a name
 * nobody uses.
 */
const OWNER_SEARCH_MESSAGES: ReadonlyMap<string, string> = new Map([
  ['owner-node-unknown', "Context Graph read authority is temporarily unavailable: no connected node has the settings signed by the graph's owner, and this node doesn't know the owner's node yet. Check the graph id, make sure the owner's node is online, and try again in a minute."],
  ['owner-node-unreachable', "Context Graph read authority is temporarily unavailable: no connected node has the settings signed by the graph's owner, and the owner's node could not be reached. Make sure the owner's node is online, and try again in a minute."],
  ['owner-node-without-settings', "Context Graph read authority is temporarily unavailable: the node of the graph's owner was asked and gave no signed settings for this graph. Check the graph id, and ask the owner whether the graph is public."],
]);

export function ownerSearchMessage(attribution: ContextGraphReadAuthorityAttribution): string | undefined {
  return attribution.ownerSearch === undefined ? undefined : OWNER_SEARCH_MESSAGES.get(attribution.ownerSearch);
}

export interface ReadAuthorityDiagnosticsOptions {
  readonly logger?: Pick<Logger, 'info' | 'warn'>;
  /** Monotonic milliseconds; defaults to `performance.now()`. */
  readonly now?: () => number;
  /** How often one attribution may raise a warning. */
  readonly intervalMs?: number;
  /** How many attributions are remembered at once, least recently warned first out. */
  readonly cacheMax?: number;
}

export interface ReadAuthorityDiagnostics {
  /** Logs one line for a read-authority 503 under `ctx`'s operation id. */
  record(ctx: OperationContext, attribution: ContextGraphReadAuthorityAttribution): void;
}

const ATTRIBUTION_TOKEN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** An attribution token as the agent emits them; anything else logs as `unknown`. */
export function attributionToken(value: string): string {
  return ATTRIBUTION_TOKEN.test(value) ? value : 'unknown';
}

/**
 * Server-side attribution for read-authority 503s (#2834): the authority
 * source, its reason, the dependency that could not answer (store, chain,
 * local state or unknown) and, where the agent classifies the reason's detail,
 * that detail code. Every 503 gets exactly one line under its own
 * operation id, so the id a response carries can always be found. The first
 * 503 of an attribution in a window is a warning, which reports how many
 * repeats it held back since the previous one; repeats in between are info
 * lines. Only attribution tokens are logged, never graph ids, callers or raw
 * dependency errors.
 */
export function createReadAuthorityDiagnostics(
  options: ReadAuthorityDiagnosticsOptions = {},
): ReadAuthorityDiagnostics {
  const logger = options.logger ?? new Logger('read-authority');
  const warningDue = createWarningGate(
    options.now ?? (() => performance.now()),
    options.intervalMs ?? 60_000,
    options.cacheMax ?? 128,
  );
  return {
    record(ctx, attribution) {
      const detail = `source=${attributionToken(attribution.source)}`
        + ` reason=${attributionToken(attribution.reason)}`
        + ` dependency=${attributionToken(attribution.dependency)}`
        + (attribution.detailCode === undefined ? '' : ` detail=${attributionToken(attribution.detailCode)}`);
      const decision = warningDue(detail);
      if (decision.warn) {
        logger.warn(
          ctx,
          `Context Graph read authority unavailable, answered 503: ${detail}`
            + (decision.heldBack > 0 ? ` (${decision.heldBack} more since the last warning)` : ''),
        );
      } else {
        logger.info(ctx, `Context Graph read authority unavailable, answered 503 (repeat): ${detail}`);
      }
    },
  };
}
