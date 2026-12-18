/**
 * Derive a unified activity feed from the project's memory.
 *
 * For each entity that has *some* date predicate, we treat it as an
 * "activity item" at that time. Priority for which predicate drives the
 * timestamp (first match wins):
 *
 *   1. dcterms:created              — generic, emitted by importers
 *   2. github:mergedAt / closedAt   — PR / issue lifecycle
 *   3. decisions:date               — decision authored-at
 *   4. tasks:dueDate                — task target date (proxy for "coming up")
 *
 * Items are sorted newest-first and carry their attribution agent (via
 * prov:wasAttributedTo) so the feed can render an AgentChip per row.
 *
 * This is intentionally client-side: every memory triple is already in
 * the hook's cache, and the feed is a pure derivation. No extra SPARQL.
 *
 * **N6 — event classification.** Originally the feed allowlisted a small
 * set of "interesting" types (Decision / Task / PR / Issue / Commit) and
 * silently dropped every other entity, so a Context Graph full of
 * imported knowledge displayed "No activity yet" even when many entities
 * had been imported with `dcterms:created` timestamps. The feed now
 * surfaces every entity with a parseable timestamp and tags each item
 * with an `event` discriminator so the renderer can adapt the icon,
 * copy and per-row chrome:
 *
 *   - `'typed'`   — entity matches one of the historical ACTIVITY_TYPES
 *                    (preserved verbatim so AgentProfileView and the
 *                    existing decision/task/PR feed shape unchanged).
 *   - `'added'`   — pure import: the entity has a timestamp but isn't
 *                    one of the typed-activity kinds.
 *   - `'promoted'` / `'published'` — reserved for later commits in this
 *                    series; surfaced from `_shared_memory_meta`
 *                    WorkspaceOperation records (not derived from the
 *                    entity-list pass below).
 */
import { useMemo } from 'react';
import { canonicalEntityUri, uriTail, type MemoryEntity, type TrustLevel } from './useMemoryEntities.js';
import type { FeedEvent } from './activity-event.js';

// Priority order — first predicate that has a parseable value wins.
const TIMESTAMP_PREDICATES = [
  'http://purl.org/dc/terms/created',
  'http://dkg.io/ontology/github/mergedAt',
  'http://dkg.io/ontology/github/closedAt',
  'http://dkg.io/ontology/decisions/date',
  'http://dkg.io/ontology/tasks/dueDate',
];

const PROV_WAS_ATTRIBUTED_TO = 'http://www.w3.org/ns/prov#wasAttributedTo';

/**
 * Entity types that surface as "typed" activity rows (the original feed
 * shape — decision proposed, task done, PR merged, etc.). Imported
 * entities whose `rdf:type` is not in this set become `'added'` rows
 * instead (see `event` on `ActivityItem`).
 */
const ACTIVITY_TYPES = new Set([
  'http://dkg.io/ontology/decisions/Decision',
  'http://dkg.io/ontology/tasks/Task',
  'http://dkg.io/ontology/github/PullRequest',
  'http://dkg.io/ontology/github/Issue',
  'http://dkg.io/ontology/github/Commit',
]);

/**
 * Discriminator on every activity item. Drives the row icon / copy.
 * `'typed'` preserves the legacy decision/task/PR feed shape; `'added'`
 * is the N6 broadening — any entity with a timestamp that isn't one of
 * the historical typed activities. `'promoted'` / `'published'` are
 * threaded through in later commits in this series and originate from
 * `_shared_memory_meta` WorkspaceOperation records, not the
 * entity-list pass.
 */
export type ActivityEvent = 'added' | 'typed' | 'promoted' | 'published';

export interface ActivityItem {
  timeSource?: 'finalized';
  /**
   * Stable per-event identifier — `${event}|${opUri ?? entity.uri}|${atIso}`.
   * Same entity URI can produce several rows in one feed (`added` +
   * `promoted` for an entity that was both imported and promoted, or
   * two `promoted` rows for two distinct promoters / re-promotions),
   * so keying React's list by `entity.uri` would collide and
   * reconcile the wrong row on updates. Renderers MUST key off `id`.
   */
  id: string;
  /**
   * N6 polish — number of root entities included in a promoted
   * assertion bundle. Sourced from `dkg:rootEntity` triples emitted
   * by `generateAssertionPromotedMetadata`. Undefined for non-
   * lifecycle rows and for created rows (the creator metadata does
   * not emit `dkg:rootEntity`).
   */
  entityCount?: number;
  entity: MemoryEntity;
  /**
   * Primary activity timestamp — `null` means the entity is relevant
   * (matches filters, has a known type) but carries no parseable date
   * predicate. Bucketed into an "Undated" group at the end of the feed
   * so agent profile pages show every authored item even when the seed
   * didn't emit creation timestamps.
   */
  at: Date | null;
  authorUri: string | null;
  /**
   * Primary rdf:type of the entity (first match from ACTIVITY_TYPES),
   * or `null` for `'added'` rows whose entity doesn't have one of the
   * historical typed-activity kinds. Renderers should fall back to a
   * neutral "added" treatment when this is `null`.
   */
  kindUri: string | null;
  /** Which sub-graph this activity lives in. */
  subGraph: string | null;
  /** Trust layer — drives the coloured dot in the feed. */
  layer: TrustLevel;
  /** N6 event-kind discriminator — see `ActivityEvent`. */
  event: ActivityEvent;
  /**
   * Whether the row should navigate when clicked. `false` for stub
   * promotion rows whose underlying root isn't in `rawMemory.entities`
   * — `ProjectView.openEntityDetail` would clear the selection
   * immediately because `selectedEntity` resolves to `null`, so we
   * render those rows as static text (the event still appears in the
   * timeline; only the navigation is suppressed). Defaults to `true`.
   */
  clickable: boolean;
}

function parseDateLike(s: string): Date | null {
  const stripped = s.replace(/^"|"$/g, '').replace(/^"(.+)"(?:@\w+|\^\^.+)?$/, '$1');
  const d = new Date(stripped);
  return Number.isFinite(d.getTime()) ? d : null;
}

/**
 * Stable per-event id (Code1 fix). The same entity URI can appear in
 * several rows (`added` from an import + `promoted` from a WM→SWM
 * transition + a second `promoted` from a re-promotion by a different
 * agent), so keying React's list by `entity.uri` would collide and
 * reconcile the wrong row on updates. The id is event-discriminated
 * + tied to either the operation URI (for transition events) or the
 * entity URI (for entity-derived events), plus the row's timestamp.
 *
 * Codex Code4 (PR #656) — promotion rows additionally include the
 * `rootUri` so a single `WorkspaceOperation` that promotes several
 * roots produces a distinct id per root (one op URI + multiple roots
 * at the same timestamp would otherwise collide on `${event}|${opUri}|${ts}`).
 */
export function buildActivityId(
  event: ActivityEvent,
  subjectUri: string,
  at: Date | null,
  rootUri?: string,
): string {
  const ts = at ? at.toISOString() : 'no-ts';
  if (rootUri && rootUri !== subjectUri) {
    return `${event}|${subjectUri}|${rootUri}|${ts}`;
  }
  return `${event}|${subjectUri}|${ts}`;
}

/**
 * Pick the primary activity-timestamp for an entity: walks TIMESTAMP_PREDICATES
 * and returns the first parseable value.
 */
function timestampOf(entity: MemoryEntity): Date | null {
  for (const pred of TIMESTAMP_PREDICATES) {
    const vals = entity.properties.get(pred);
    if (!vals?.length) continue;
    for (const v of vals) {
      const d = parseDateLike(v);
      if (d) return d;
    }
  }
  return null;
}

function authorOf(entity: MemoryEntity): string | null {
  for (const c of entity.connections) {
    if (c.predicate === PROV_WAS_ATTRIBUTED_TO) return c.targetUri;
  }
  return null;
}

function primaryActivityType(entity: MemoryEntity): string | null {
  for (const t of entity.types) {
    if (ACTIVITY_TYPES.has(t)) return t;
  }
  return null;
}

function primarySubGraph(entity: MemoryEntity): string | null {
  for (const sg of entity.subGraphs) {
    if (sg !== 'meta') return sg;
  }
  return null;
}

export interface UseProjectActivityOptions {
  /** Max rows returned. Defaults to 200 — plenty for "what happened recently". */
  limit?: number;
  /** Optional: filter by agent URI. Useful for agent profile views. */
  agentUri?: string;
  /** Optional: filter by entity-type IRI. */
  typeIri?: string;
  /** Optional: filter by sub-graph slug. */
  subGraph?: string;
  /**
   * When true (default) entities without a parseable timestamp are
   * still included, sorted after all dated items. Set false for the
   * project-home "recent" feed where we strictly want temporal data.
   */
  includeUndated?: boolean;
  /**
   * Skip rows whose `event` is in this set during the row loop —
   * BEFORE sort+slice. The joiner sets this to `['added']` when the
   * lifecycle source is supplying its own bundle-level created rows,
   * so a flood of imports doesn't push older typed Decision/Task/PR
   * rows out of the `limit` window before the joiner gets to suppress
   * the imports (PR #694 Comment 14 — silent data loss).
   */
  excludeEvents?: ReadonlyArray<ActivityEvent>;
}

/**
 * Base hook return shape — `items` plus an explicit `hasMore` signal
 * so the joiner (and indirectly the ActivityFeed saturation badge)
 * can render an honest "more than `limit` rows existed" indicator on
 * non-lifecycle paths too (PR #694 Comment 15). `hasMore` is computed
 * from the post-filter, pre-slice count — surfaces overflow even
 * when `excludeEvents` was active.
 */
export interface ProjectActivityResult {
  items: ActivityItem[];
  hasMore: boolean;
}

export function useProjectActivity(
  entityList: MemoryEntity[],
  opts: UseProjectActivityOptions = {},
): ProjectActivityResult {
  const {
    limit = 200,
    agentUri,
    typeIri,
    subGraph,
    includeUndated = true,
    excludeEvents,
  } = opts;
  const excludeKey = excludeEvents ? [...excludeEvents].sort().join(',') : '';
  return useMemo(() => {
    const excludeSet = excludeEvents && excludeEvents.length > 0
      ? new Set<ActivityEvent>(excludeEvents)
      : null;
    const out: ActivityItem[] = [];
    for (const e of entityList) {
      const kindUri = primaryActivityType(e);
      // typeIri filter pins the feed to a specific typed-activity kind
      // (used by AgentProfileView's per-type stat chips). When set, the
      // entity must have that exact `kindUri` — `'added'` rows are
      // dropped from the slice. Without `typeIri` we keep both `typed`
      // and `added` items.
      if (typeIri && kindUri !== typeIri) continue;
      const at = timestampOf(e);
      // No-timestamp + includeUndated: only surface entities with a
      // recognised type so the Undated bucket on AgentProfileView
      // stays focused on authored work, not every random untyped
      // entity in the project.
      if (!at) {
        if (!includeUndated) continue;
        if (!kindUri) continue;
      }
      const author = authorOf(e);
      if (agentUri && author !== agentUri) continue;
      const sg = primarySubGraph(e);
      if (subGraph && sg !== subGraph) continue;
      const event: ActivityEvent = kindUri ? 'typed' : 'added';
      if (excludeSet && excludeSet.has(event)) continue;
      // Per-event id (Code1) — typed/added rows have at most one of
      // each event-kind per entity, so `${event}|${uri}|${atIso}` is
      // stable across re-renders even if the same URI later gains a
      // `'promoted'` row from the joiner.
      const id = buildActivityId(event, e.uri, at);
      out.push({
        id,
        entity: e,
        at,
        authorUri: author,
        kindUri,
        subGraph: sg,
        layer: e.trustLevel,
        event,
        // Entity-derived rows always have a resolvable entity in
        // `rawMemory` (we iterated `entityList` to get here), so they
        // can always navigate.
        clickable: true,
      });
    }
    // Dated items newest-first; undated items go last, ordered by label
    // for stable scan-ability.
    out.sort((a, b) => {
      if (a.at && b.at) return b.at.getTime() - a.at.getTime();
      if (a.at && !b.at) return -1;
      if (!a.at && b.at) return 1;
      return a.entity.label.localeCompare(b.entity.label);
    });
    return { items: out.slice(0, limit), hasMore: out.length > limit };
  }, [entityList, limit, agentUri, typeIri, subGraph, includeUndated, excludeKey]);
}

/** Bucket items into "Today / Yesterday / Earlier this week / <month>" groups. */
export interface ActivityBucket {
  key: string;
  label: string;
  items: ActivityItem[];
}

export function bucketActivity(items: ActivityItem[], now: Date = new Date()): ActivityBucket[] {
  const startOfDay = (d: Date) => {
    const c = new Date(d);
    c.setHours(0, 0, 0, 0);
    return c;
  };
  const today = startOfDay(now);
  const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
  const weekAgo = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);

  const buckets: Record<string, ActivityBucket> = {};
  const order: string[] = [];
  const push = (key: string, label: string, item: ActivityItem) => {
    if (!buckets[key]) {
      buckets[key] = { key, label, items: [] };
      order.push(key);
    }
    buckets[key].items.push(item);
  };

  for (const item of items) {
    if (!item.at) {
      push('undated', 'Undated', item);
      continue;
    }
    const day = startOfDay(item.at);
    if (day.getTime() === today.getTime()) {
      push('today', 'Today', item);
    } else if (day.getTime() === yesterday.getTime()) {
      push('yesterday', 'Yesterday', item);
    } else if (item.at.getTime() >= weekAgo.getTime()) {
      push('this-week', 'Earlier this week', item);
    } else {
      const m = item.at.toLocaleString(undefined, { month: 'long', year: 'numeric' });
      push(`m-${m}`, m, item);
    }
  }
  // Always float Undated to the bottom, even if it was the first key added.
  const undatedIdx = order.indexOf('undated');
  if (undatedIdx !== -1 && undatedIdx < order.length - 1) {
    order.splice(undatedIdx, 1);
    order.push('undated');
  }
  return order.map(k => buckets[k]);
}

// N6 polish (task #23) — bundle-keyed activity rows sourced from
// `dkg:AssertionCreated` / `dkg:AssertionPromoted` events
// (`useAssertionLifecycleEvents`). One row per event (a single
// promote action with N root entities renders as ONE row, not N),
// agent-DID-keyed for clean attribution (no `12D3…` peer ids in
// the author column).
//
// Rows are intentionally non-interactive in this PR: clicking lands
// on an assertion-detail view that S4 will introduce; until then
// surfacing the entity-detail click would resolve to nothing useful.
// Renderer reads `clickable: false` and emits a static row.
export interface BuildLifecycleActivityRowsOptions {
  agentUri?: string;
  subGraph?: string;
  limit?: number;
}

export function buildLifecycleActivityRows(
  events: ReadonlyArray<FeedEvent>,
  opts: BuildLifecycleActivityRowsOptions = {},
): ActivityItem[] {
  const { agentUri, subGraph, limit = 200 } = opts;
  const out: ActivityItem[] = [];
  for (const evt of events) {
    if (agentUri && evt.agentUri !== agentUri) continue;
    if (subGraph && evt.subGraph !== subGraph) continue;
    const at = parseDateLike(evt.publishedAt);
    if (!at) continue;
    const event: ActivityEvent = evt.kind === 'promoted' ? 'promoted' : 'added';
    const layer: TrustLevel = evt.kind === 'promoted' ? 'shared' : 'working';
    // Event identity distinguishes repeat shares of the same subject.
    const canonicalSubject = canonicalEntityUri(evt.subjectUri);
    out.push({
      id: JSON.stringify([event, evt.eventUri, canonicalSubject, at, evt.subGraph ?? null, evt.shareOperationId ?? null]),
      entity: {
        uri: canonicalSubject,
        label: (evt.label || uriTail(canonicalSubject)) + (evt.unverified ? ' (unverified)' : ''),
        types: [],
        trustLevel: layer,
        layers: new Set([layer]),
        subGraphs: evt.subGraph ? new Set([evt.subGraph]) : new Set(),
        properties: new Map(),
        connections: [],
      },
      at,
      authorUri: evt.unverified ? null : evt.agentUri,
      ...(evt.timeSource ? { timeSource: evt.timeSource } : {}),
      kindUri: null,
      subGraph: evt.subGraph ?? null,
      layer,
      event,
      // Per-bundle root count from `dkg:AssertionPromoted`; undefined
      // for created rows (creator metadata doesn't emit `dkg:rootEntity`).
      entityCount: evt.entityCount,
      // Pre-S4: no assertion-detail surface yet. Rows render as
      // static text instead of navigating to a `selectedEntity` that
      // ProjectView would immediately clear (same shape as Code3
      // stub-row handling on PR #656).
      clickable: false,
    });
  }
  out.sort((a, b) => {
    if (a.at && b.at) return b.at.getTime() - a.at.getTime();
    if (a.at && !b.at) return -1;
    if (!a.at && b.at) return 1;
    return a.entity.label.localeCompare(b.entity.label);
  });
  return out.slice(0, limit);
}

// PR #694 Comment 17 — `excludeEvents` is base-only. The joiner
// applies it internally for the Comment 14 fix (push `'added'`
// suppression down into base when lifecycle is the source) but
// doesn't filter `promotions` against it, so exposing it on the
// joiner's public option type would create a "filters base but not
// joined rows" inconsistency. Omit it from the joiner-facing
// options; callers who need a real cross-source filter should
// surface a follow-up.
export interface ProjectActivityEventsResult {
  items: ActivityItem[];
  hasMore: boolean;
}

export interface UseProjectActivityEventsOptions extends Omit<UseProjectActivityOptions, 'excludeEvents'> {
  /** When present, replace entity-derived additions with the graph's timeline. */
  lifecycleEvents?: ReadonlyArray<FeedEvent>;
}

// AgentProfileView uses entity activity. Overview also supplies the graph timeline.
export function useProjectActivityEvents(
  entityList: MemoryEntity[],
  opts: UseProjectActivityEventsOptions = {},
): ProjectActivityEventsResult {
  const { lifecycleEvents, ...baseOpts } = opts;
  // PR #694 Comment 14 — push the `'added'` suppression DOWN into base
  // when lifecycle is supplied. Filtering at source means base's slice
  // operates on the post-filter set, so typed Decision/Task/PR rows
  // can't be silently dropped by a flood of imports ranking above them.
  const useLifecycle = lifecycleEvents != null;
  // `excludeEvents` isn't on `UseProjectActivityEventsOptions` (Comment
  // 17 — base-only), so callers can't pass it through; we set it here
  // for the Comment 14 fix (push `'added'` suppression into base when
  // lifecycle is the source).
  const baseExcludeEvents = useLifecycle ? ['added' as const] : undefined;
  const baseResult = useProjectActivity(entityList, { ...baseOpts, excludeEvents: baseExcludeEvents });
  return useMemo(() => {
    const cap = baseOpts.limit ?? 200;
    // typeIri pins the feed to a typed-activity kind (Decision/Task/
    // PR/etc.) — promotion rows have no `kindUri` so they're dropped
    // wholesale, matching how the same filter drops `'added'` rows.
    // PR #694 Comment 15 — `hasMore` from base is now honest (computed
    // from the post-filter, pre-slice count) so we can propagate it
    // instead of hard-coding `false`.
    if (opts.typeIri || !lifecycleEvents) return { items: baseResult.items, hasMore: baseResult.hasMore };
    const promotions = buildLifecycleActivityRows(lifecycleEvents, {
      agentUri: baseOpts.agentUri,
      subGraph: baseOpts.subGraph,
      limit: Number.POSITIVE_INFINITY,
    });

    const merged = [...baseResult.items, ...promotions];
    merged.sort((a, b) => {
      if (a.at && b.at) return b.at.getTime() - a.at.getTime();
      if (a.at && !b.at) return -1;
      if (!a.at && b.at) return 1;
      return a.entity.label.localeCompare(b.entity.label);
    });
    // Combined overflow: either base overflowed its own cap (some
    // typed/added rows didn't fit) OR the merge with promotions
    // overflowed (cap is shared across all streams). Either means
    // there's more activity than the badge total represents.
    const hasMore = baseResult.hasMore || merged.length > cap;
    return { items: merged.slice(0, cap), hasMore };
  }, [baseResult, lifecycleEvents, baseOpts.agentUri, baseOpts.subGraph, baseOpts.limit, opts.typeIri]);
}

/** "2h ago" / "3d ago" / "Apr 18" — compact relative-time label. */
export function relativeTime(d: Date | null, now: Date = new Date()): string {
  if (!d) return '—';
  const diffMs = now.getTime() - d.getTime();
  const absMs = Math.abs(diffMs);
  const future = diffMs < 0;
  const m = 60_000, h = m * 60, day = h * 24;
  if (absMs < m) return future ? 'in a moment' : 'just now';
  if (absMs < h)  return future ? `in ${Math.floor(absMs / m)}m`  : `${Math.floor(absMs / m)}m ago`;
  if (absMs < day) return future ? `in ${Math.floor(absMs / h)}h`  : `${Math.floor(absMs / h)}h ago`;
  if (absMs < 7 * day) return future ? `in ${Math.floor(absMs / day)}d` : `${Math.floor(absMs / day)}d ago`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
