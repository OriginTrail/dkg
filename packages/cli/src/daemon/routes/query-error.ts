/**
 * Query-error classification policy for `/api/query`.
 *
 * Extracted from routes/query.ts (PR #2330 review): that file is a ~1.4k-line
 * mixed-purpose route, and the policy had grown into two cooperating exported
 * helpers with an implicit ordering dependency between them. One classifier
 * owns it now — typed errors are a terminal branch, legacy message matching
 * applies only to untyped ones — so there is a single place to add a rule and
 * no way to place it wrongly.
 */
import type { ServerResponse } from "node:http";
import {
  SEMANTICS_UNSUPPORTED_CODE,
  UNSCOPED_QUERY_INVALIDATED_CODE,
  UNSCOPED_QUERY_INVALIDATED_MESSAGE,
  UNSCOPED_QUERY_NEEDS_CONTEXT_GRAPH_CODE,
  VIEW_NOT_READY_CODE,
} from "@origintrail-official/dkg-core";
import { isSparqlHttpResponseError } from "@origintrail-official/dkg-storage";
import {
  isQueryResultTooLargeError,
} from '@origintrail-official/dkg-agent';
import { jsonResponse } from "../http-utils.js";
import { isStoreInternalLimit, storeInternalLimitResponseBody } from "../store-internal-limit.js";

/**
 * Recognised structurally rather than by importing `@origintrail-official/dkg-query`.
 * The cli package does not depend on it directly (the error arrives through the
 * agent), and adding a dependency would put this change behind the CODEOWNERS
 * gate on the per-package manifests for no behavioural gain. Source of truth for
 * the constant is `packages/query/src/caller-sparql-error.ts`.
 */
const CALLER_SPARQL_REJECTED_CODE = "CALLER_SPARQL_REJECTED";

function isCallerSparqlRejected(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const c = err as { code?: unknown; status?: unknown; message?: unknown };
  return (
    c.code === CALLER_SPARQL_REJECTED_CODE &&
    typeof c.status === "number" &&
    Number.isFinite(c.status) &&
    typeof c.message === "string"
  );
}

/**
 * Legacy message families, for errors with no typed carrier.
 *
 * GH#1758 was a silent re-regression of #889 precisely because this condition
 * lived inline inside a catch block, so nothing could assert on it.
 */
function isLegacyClientQueryMessage(msg: string): boolean {
  return (
    
        msg.startsWith("SPARQL rejected:") ||
        msg.startsWith("Parse error") ||
        // #889: oxigraph surfaces SPARQL syntax errors as
        // `error at <line>:<col>: expected one of ...` (e.g. a missing
        // closing brace or an incomplete triple). These are client input
        // errors, not server faults — classify them as 400 to match the
        // existing `SPARQL rejected:` / `must start with ...` handling
        // instead of letting them fall through to a 500.
        /^error at \d+:\d+:/.test(msg) ||
        /must start with (SELECT|CONSTRUCT|ASK|DESCRIBE)/i.test(msg) ||
        msg.includes("was removed in V10") ||
        msg.includes("agentAddress is required") ||
        msg.includes("requires a contextGraphId") ||
        msg.includes("cannot be combined with") ||
        msg.startsWith("Scoped query violation:") ||
        // A-1 review: DKGAgent.query throws these when the caller sends
        // a non-string `agentAddress` / `callerAgentAddress` in the
        // body. Classify as 400 so malformed input is a clean client
        // error instead of a 500.
        msg.startsWith("query: 'agentAddress' must be a string") ||
        msg.startsWith("query: 'callerAgentAddress' must be a string") ||
        // P-13 review: `resolveViewGraphs` validates `minTrust` now,
        // so direct callers that forward a string / out-of-range
        // value get a 400 instead of a 500.
        msg.startsWith("Invalid minTrust")
  );
}

/**
 * Should `/api/query` answer 400 for this thrown error?
 *
 * `true` renders a 400; `false` rethrows as a server fault.
 *
 * A bare upstream status is NOT sufficient (PR #2330 review): one request also
 * runs engine-generated queries for access control, graph resolution and
 * metadata scans, and a store rejecting one of those with 400 is an
 * integration fault, not a malformed caller query. The query engine marks the
 * single store call that carried caller-supplied SPARQL; only that marker — or
 * a legacy message family with no typed carrier — yields a 400.
 *
 * This is the sole exported classifier. The legacy message matcher stays
 * private so the provenance-first rule cannot be bypassed.
 */
export function isClientQueryFailure(err: unknown): boolean {
  if (isQueryResultTooLargeError(err)) return false;
  // 1. Provenance wins: the engine marked this as the caller's own SPARQL.
  if (isCallerSparqlRejected(err)) return true;

  // 2. A TYPED store error that was NOT marked is terminal — it came from an
  //    engine-generated query, so it is a server fault no matter what its
  //    rendered message happens to look like. Without this, a store rejection
  //    whose body contained e.g. "Query must start with SELECT" would fall
  //    through to the legacy families below and be reported as the caller's
  //    fault, defeating the provenance rule (PR #2330 review).
  if (isSparqlHttpResponseError(err)) return false;

  // 3. Legacy families, for errors with no typed carrier at all.
  const msg = (err as { message?: unknown })?.message;
  return typeof msg === "string" && isLegacyClientQueryMessage(msg);
}

/**
 * The agent's marker for an unscoped query whose result it withheld because
 * the dataset or its read-authority facts changed while the query ran.
 * Recognised by the dkg-core code, not by the agent's internal error class.
 */
function isUnscopedQueryInvalidated(err: unknown): boolean {
  const shaped = err as { code?: unknown; retryable?: unknown } | null | undefined;
  return shaped?.code === UNSCOPED_QUERY_INVALIDATED_CODE && shaped.retryable === true;
}

/** A merged view query's answer about the view itself, recognised by its dkg-core code. */
function viewSemanticsFailure(err: unknown): { code: string; message: string; hint?: string; retryAfterSeconds?: number } | null {
  const shaped = err as { code?: unknown; message?: unknown; hint?: unknown; retryAfterSeconds?: unknown } | null | undefined;
  if (shaped?.code !== VIEW_NOT_READY_CODE && shaped?.code !== SEMANTICS_UNSUPPORTED_CODE) return null;
  return {
    code: shaped.code,
    message: typeof shaped.message === "string" ? shaped.message : "",
    hint: typeof shaped.hint === "string" ? shaped.hint : undefined,
    retryAfterSeconds: typeof shaped.retryAfterSeconds === "number" && shaped.retryAfterSeconds > 0
      ? Math.ceil(shaped.retryAfterSeconds) : undefined,
  };
}

/**
 * Answer a failed `/api/query` whose failure has an answer of its own, and say
 * whether it did. `false` leaves the error to the daemon's top-level mapping.
 *
 * - A node-side store limit was reached: a retryable 503 `STORE_INTERNAL_LIMIT`.
 *   It is the node's own state, so it is never the caller's 413.
 * - The store cannot answer the query without a context graph: 400
 *   `UNSCOPED_QUERY_NEEDS_CONTEXT_GRAPH`, with the sentence the agent throws.
 * - The caller's own SPARQL was rejected: 400, see {@link isClientQueryFailure}.
 * - A merged view query: 503 `VIEW_NOT_READY` with `Retry-After` while its scope is not
 *   ready, 400 `SEMANTICS_UNSUPPORTED` where merged does not apply.
 * - An unscoped result was withheld: a retryable 503. Losing that check says
 *   nothing about the request and the same query succeeds once the write has
 *   settled, so it gets the shape of the route's other transient answers, not
 *   a 500. The sentence is the one the agent throws.
 */
export function respondToQueryFailure(res: ServerResponse, err: unknown): boolean {
  // A node-side limit is the node's own state, never the caller's result size:
  // it is answered before, and never as, the 413 below.
  if (isStoreInternalLimit(err)) {
    jsonResponse(res, 503, storeInternalLimitResponseBody(err), undefined, { "Retry-After": "1" });
    return true;
  }
  if (isQueryResultTooLargeError(err)) {
    jsonResponse(res, 413, { error: err.message, code: err.code,
      limitBytes: err.maxBytes, actualBytes: err.actualBytes });
    return true;
  }
  if ((err as { code?: unknown } | null)?.code === 'CORE_CACHE_QUERY_TRUST_REQUIRED') {
    jsonResponse(res, 409, { code: 'CORE_CACHE_QUERY_TRUST_REQUIRED', error: 'Explicit acceptance of core-cache evidence is required for this context graph' });
    return true;
  }
  const view = viewSemanticsFailure(err);
  if (view?.code === VIEW_NOT_READY_CODE) {
    jsonResponse(res, 503, { error: view.message, code: view.code, retryable: true, hint: view.hint }, undefined,
      { "Retry-After": String(view.retryAfterSeconds ?? 1) });
    return true;
  }
  if (view) {
    jsonResponse(res, 400, { error: view.message, code: view.code, hint: view.hint });
    return true;
  }
  const unscoped = err as { code?: unknown; message?: unknown } | null | undefined;
  if (unscoped?.code === UNSCOPED_QUERY_NEEDS_CONTEXT_GRAPH_CODE) {
    jsonResponse(res, 400, { error: unscoped.message, code: unscoped.code });
    return true;
  }
  if (isClientQueryFailure(err)) {
    jsonResponse(res, 400, { error: (err as { message?: unknown } | null)?.message ?? "" });
    return true;
  }
  if (isUnscopedQueryInvalidated(err)) {
    jsonResponse(
      res,
      503,
      { error: UNSCOPED_QUERY_INVALIDATED_MESSAGE, code: UNSCOPED_QUERY_INVALIDATED_CODE, retryable: true },
      undefined,
      { "Retry-After": "1" },
    );
    return true;
  }
  return false;
}
