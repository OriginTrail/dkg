import { createElement, useMemo, type ReactNode } from 'react';
import {
  useMemoryEntities,
  canonicalEntityUri,
  type TrustLevel,
  type MemoryEntity,
  type Triple,
  type LayeredTriple,
} from '../../hooks/useMemoryEntities.js';
import {
  VIZ_ANCHOR_TYPE, VIZ_AGENT_TYPE,
  VIZ_PRED_ANCHORED_IN, VIZ_PRED_SIGNED_BY, VIZ_PRED_CONSENSUS,
} from '../../hooks/useVerifiableMemoryAnchors.js';
import { memoryGraphLabels } from '../../lib/memoryLabels.js';
import { LAYER_CONFIG } from './layer-presentation.js';
import { VM_ANCHOR_RING_WIDTH } from '../../layer-colors.js';
import { ENTITY_TYPE_KINDS, kindSlot } from '../../entity-kind-colors.js';
import { dataSlotHex, type GraphPalette } from '../../graph-palette.js';
import { agentHexForUri } from '../../hooks/useAgents.js';
import type { ClassAppearance } from '@origintrail-official/dkg-graph-viz';
import { AppWindow, BookOpen, Box, Building2, Calendar, Component, File, FileCode, FileText, Globe, Hash, MessageSquare, Package, Shapes, ShoppingBag, Signpost, SquareFunction, Tag, User, type LucideIcon } from 'lucide-react';
export { LAYER_CONFIG, layerNoun, VM_TRIPLE_STAT } from './layer-presentation.js';

export type LayerView = 'overview' | 'graph-overview' | 'query' | 'wm' | 'swm' | 'vm';
export type LayerContentTab = 'items' | 'assertions' | 'graph' | 'docs';

/**
 * Whether the SWM attribution SPARQL is worth firing for the current
 * `ProjectView` route state. True only when the SWM-layer graph (the
 * sole remaining consumer) is the active view.
 *
 * PR #694 review fix — the Overview was previously included here too
 * because the activity feed read `useSwmAttributions(...).events`
 * (the WorkspaceOperation source). After the lifecycle-source
 * switch in task #23 (`useAssertionLifecycleEvents`) the Overview
 * no longer consumes this stream; firing the 5k-row SWM SPARQL on
 * every Overview render was pure waste. Trade-off: the SWM tab now
 * incurs the cold-start fetch on click instead of being pre-warmed
 * by Overview navigation. Bounded by the 10s query timeout and the
 * tab has its own loading state, so the cold-start window is
 * acceptable.
 *
 * Notably *not* gated on `selectedUri`: opening an entity detail
 * overlays the same view, and toggling the hook to `undefined` on
 * detail-open would clear its cached events and force a re-fetch on
 * detail-close, making the SWM graph's agent tints flicker out
 * during every detail round-trip (R2-Local-1, PR #656).
 */
export function shouldFetchSwmAttribution(args: {
  activeLayer: LayerView;
  activeSubGraph: string | null;
}): boolean {
  if (args.activeSubGraph) return false;
  return args.activeLayer === 'swm';
}
/** Memory layer colour per trust level, for graph node tints. */
export function trustColors(p: GraphPalette): Record<TrustLevel, string> {
  return { verified: p.layer.verified, shared: p.layer.shared, working: p.layer.working };
}

const typeIcon = (Icon: LucideIcon): ReactNode => createElement(Icon, { size: 14 });

export const TYPE_LABELS: Record<string, { icon: ReactNode; group: string }> = {
  Person: { icon: typeIcon(User), group: 'People' },
  SoftwareApplication: { icon: typeIcon(AppWindow), group: 'Software' },
  SoftwareSourceCode: { icon: typeIcon(FileCode), group: 'Code' },
  Organization: { icon: typeIcon(Building2), group: 'Organizations' },
  Event: { icon: typeIcon(Calendar), group: 'Events' },
  ChooseAction: { icon: typeIcon(Signpost), group: 'Decisions' },
  DefinedTerm: { icon: typeIcon(BookOpen), group: 'Concepts' },
  CreativeWork: { icon: typeIcon(FileText), group: 'Documents' },
  Product: { icon: typeIcon(ShoppingBag), group: 'Products' },
  ConversationTurn: { icon: typeIcon(MessageSquare), group: 'Conversations' },
  Thing: { icon: typeIcon(Shapes), group: 'Other' },
  Package: { icon: typeIcon(Package), group: 'Packages' },
  File: { icon: typeIcon(File), group: 'Files' },
  Class: { icon: typeIcon(Box), group: 'Classes' },
  Interface: { icon: typeIcon(Component), group: 'Interfaces' },
  Function: { icon: typeIcon(SquareFunction), group: 'Functions' },
  TypeAlias: { icon: typeIcon(Tag), group: 'Types' },
  Enum: { icon: typeIcon(Hash), group: 'Enums' },
  ExternalModule: { icon: typeIcon(Globe), group: 'External Modules' },
};

export const PROV_WAS_ATTRIBUTED_TO = 'http://www.w3.org/ns/prov#wasAttributedTo';
export const AGENT_NS = 'http://dkg.io/ontology/agent/';
export const AGENT_CREATED_BY   = AGENT_NS + 'createdBy';
export const AGENT_PROMOTED_BY  = AGENT_NS + 'promotedBy';
export const AGENT_PUBLISHED_BY = AGENT_NS + 'publishedBy';
export const AGENT_CREATED_AT   = AGENT_NS + 'createdAt';
export const AGENT_PROMOTED_AT  = AGENT_NS + 'promotedAt';
export const AGENT_PUBLISHED_AT = AGENT_NS + 'publishedAt';
export function entityAuthorUri(e: MemoryEntity): string | null {
  for (const c of e.connections) {
    if (c.predicate === PROV_WAS_ATTRIBUTED_TO) return c.targetUri;
  }
  return null;
}

/**
 * Resolve who performed a specific layer transition on an entity.
 * Prefers the per-transition predicate (`:createdBy` / `:promotedBy` /
 * `:publishedBy`) and falls back to the authoritative
 * `prov:wasAttributedTo` when the transition agent isn't set — which is
 * the case for entities promoted in bulk by a seed script.
 */
export function transitionAgentUri(
  e: MemoryEntity,
  step: 'created' | 'promoted' | 'published',
): string | null {
  const stepPred = step === 'created'
    ? AGENT_CREATED_BY
    : step === 'promoted'
      ? AGENT_PROMOTED_BY
      : AGENT_PUBLISHED_BY;
  for (const c of e.connections) {
    if (c.predicate === stepPred) return c.targetUri;
  }
  // Fallback: whoever authored the entity is the best guess for this
  // transition's actor until the live promote/publish flow starts
  // writing its own attribution triples.
  return entityAuthorUri(e);
}

/** Parse the matching timestamp if set; otherwise return null. */
export function transitionAtISO(
  e: MemoryEntity,
  step: 'created' | 'promoted' | 'published',
): string | null {
  const stepPred = step === 'created'
    ? AGENT_CREATED_AT
    : step === 'promoted'
      ? AGENT_PROMOTED_AT
      : AGENT_PUBLISHED_AT;
  const vals = e.properties.get(stepPred);
  return vals?.[0] ?? null;
}

export function shortType(uri: string): string {
  const hash = uri.lastIndexOf('#');
  const slash = uri.lastIndexOf('/');
  const cut = Math.max(hash, slash);
  return cut >= 0 ? uri.slice(cut + 1) : uri;
}

export function shortPred(uri: string): string {
  const hash = uri.lastIndexOf('#');
  const slash = uri.lastIndexOf('/');
  const cut = Math.max(hash, slash);
  const raw = cut >= 0 ? uri.slice(cut + 1) : uri;
  return raw.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
}

export function entityMeta(e: MemoryEntity, profile?: { forType: (iri: string) => { icon?: string; label?: string; color?: string } } | null) {
  // Prefer a profile binding if one is declared for any of the entity's
  // rdf:type IRIs — this is what makes the same UI render differently for
  // code / github / decisions / tasks (or a book project) purely from data.
  if (profile) {
    for (const t of e.types) {
      const b = profile.forType(t);
      const fallbackLabel = shortType(t);
      const primaryType = b.label ?? fallbackLabel;
      if (b.icon || b.color || b.label) {
        return {
          icon: b.icon ?? (TYPE_LABELS[fallbackLabel]?.icon ?? TYPE_LABELS.Thing.icon),
          group: b.label ?? (TYPE_LABELS[fallbackLabel]?.group ?? TYPE_LABELS.Thing.group),
          color: b.color,
          type: primaryType,
        };
      }
    }
  }
  const primaryType = e.types[0] ? shortType(e.types[0]) : 'Entity';
  const info = TYPE_LABELS[primaryType] ?? TYPE_LABELS.Thing;
  return { ...info, type: primaryType };
}

// ─── Shared graph styling ────────────────────────────────────
// Rich palette for known ontologies — applied in any RdfGraph rendered
// from this view. Nodes without matching types fall back to the layer's
// default color (WM gray / SWM amber / VM green).
export const CODE = 'http://dkg.io/ontology/code/';
// C9: code classes take their entity-kind data colour (same as the generated
// cards; type identity comes from ENTITY_TYPE_KINDS); external modules are
// neutral. C10: anchors in deep VM purple (ringed, see graphClassAppearance);
// agents neutral.

/** Node colours for code classes and VM decoration types. */
export function codeClassColors(p: GraphPalette): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [iri, kind] of Object.entries(ENTITY_TYPE_KINDS)) if (iri.startsWith(CODE)) out[iri] = dataSlotHex(p, kindSlot(kind));
  out[CODE + 'ExternalModule'] = p.neutral.node;
  out[VIZ_ANCHOR_TYPE] = p.anchor.fill;
  out[VIZ_AGENT_TYPE] = p.neutral.node;
  return out;
}

/** Edge colours. C9: code relationship edges stay neutral (the graph's
 *  default edge colour; names are on the edge labels). C10: "anchored in"
 *  ties assets to their anchor in VM purple; signed-by and consensus edges
 *  are neutral. */
export function codePredicateColors(p: GraphPalette): Record<string, string> {
  return {
    [VIZ_PRED_ANCHORED_IN]: p.layer.verified,
    [VIZ_PRED_SIGNED_BY]: p.neutral.edge,
    [VIZ_PRED_CONSENSUS]: p.neutral.edge,
  };
}

/** Node types' look beyond colour. C10: the anchor is the only outlined VM node and keeps
 *  its exact deep purple (flat fill); agents draw as initials avatars, like their chips. */
export function graphClassAppearance(p: GraphPalette): Record<string, ClassAppearance> {
  const out: Record<string, ClassAppearance> = { [VIZ_ANCHOR_TYPE]: { border: { color: p.anchor.ring, width: VM_ANCHOR_RING_WIDTH }, fill: 'flat' } };
  for (const t of AGENT_GRAPH_TYPES) out[t] = { shape: 'avatar' };
  return out;
}

// Built-in graph-viz auto-tints (schema.org → purple, prov → blue, etc) that
// would otherwise override our layer default for any node with a matching
// rdf:type. We neutralise them by mapping each to `defaultNodeColor` so the
// layer color wins for non-attribution nodes. SWM agent attribution still
// works because per-URI `nodeColors` sits ABOVE namespaceColors in the
// style-engine priority stack. Future coloring rework can drop a richer
// taxonomy in here without touching the rest of the wiring.
export function neutraliseBuiltinNamespaces(defaultColor: string): Record<string, string> {
  return {
    'https://schema.org/': defaultColor,
    'http://www.w3.org/ns/prov#': defaultColor,
    'http://xmlns.com/foaf/0.1/': defaultColor,
    'http://purl.org/dc/terms/': defaultColor,
  };
}

/** Agent node types. Graphs draw these as initials avatars (the agent chip's
 *  circle), so an agent reads as an agent in every view. */
export const AGENT_GRAPH_TYPES = [
  VIZ_AGENT_TYPE,
  AGENT_NS + 'Agent',
  AGENT_NS + 'AIAgent',
  AGENT_NS + 'HumanAgent',
];
const RDF_TYPE_IRI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const VIZ_AGENT_PREFIX = 'urn:dkg:viz:agent:';
const bareIri = (v: string) => (v.startsWith('<') && v.endsWith('>') ? v.slice(1, -1) : v);
/** The id in a VM signer URN; graph data may use the prefix with invalid percent-encoding (`%FF`), kept as written. */
const agentIdOf = (uri: string, s = uri.slice(VIZ_AGENT_PREFIX.length)) => { if (!uri.startsWith(VIZ_AGENT_PREFIX)) return uri; try { return decodeURIComponent(s); } catch { return s; } };

/** Per-node colours for agent nodes: the same hashed colour as the agent's
 *  chip (`agentHexForUri`). Synthetic VM "signed by" nodes carry the DID in
 *  their URN, so they hash the DID, as the SWM attribution colours do. */
export function agentNodeColors(triples: ReadonlyArray<{ subject: string; predicate: string; object: string }>): Record<string, string> {
  const types = new Set(AGENT_GRAPH_TYPES);
  const out: Record<string, string> = {};
  for (const t of triples) {
    if (t.predicate !== RDF_TYPE_IRI || !types.has(bareIri(t.object))) continue;
    const uri = bareIri(t.subject);
    if (out[uri]) continue;
    out[uri] = agentHexForUri(agentIdOf(uri));
  }
  return out;
}

export function buildLayerGraphOptions(
  layer: 'wm' | 'swm' | 'vm',
  palette: GraphPalette,
  nodeColors?: Record<string, string>,
) {
  // The SWM layer says where a statement lives. Only its recorded roots
  // carry attribution. An object reference alone is not evidence of authorship.
  const color = layer === 'swm' ? palette.neutral.node : palette.layer[LAYER_CONFIG[layer].trustLevel];
  // VM ("Verifiable Memory") is the DKG hero view — we deliberately juice it:
  // thicker & brighter edges, bigger hub/leaf spread, higher gradient so every
  // node reads as a "trust gem". WM/SWM stay quieter so VM clearly wins the
  // eye. This is the visual equivalent of "this knowledge is anchored on-chain".
  const isVM = layer === 'vm';
  return {
    labelMode: 'humanized' as const,
    renderer: '2d' as const,
    labels: memoryGraphLabels({ minZoomForLabels: isVM ? 0.2 : 0.3 }),
    style: {
      classColors: codeClassColors(palette),
      predicateColors: codePredicateColors(palette),
      classAppearance: graphClassAppearance(palette),
      namespaceColors: neutraliseBuiltinNamespaces(color),
      // StyleEngine keeps previous overrides when the property is absent.
      // Explicitly clear them on an empty result, error or layer change.
      nodeColors: nodeColors ?? {},
      defaultNodeColor: color,
      defaultEdgeColor: isVM ? palette.layer.verified : palette.neutral.edge, // VM: layer-purple edges; WM/SWM neutral (C15)
      edgeWidth: isVM ? 1.8 : 1.2,
      // VM anchors fan out to many assets; their edge labels pile up at
      // overview zoom. Show them only once zoomed in.
      edgeLabelMinZoom: isVM ? 1.2 : 0.3,
      // Keep VM very slightly bolder than WM/SWM for hierarchy, but well
      // below the previous 16/17 — those drowned dense layouts in text.
      fontSize: isVM ? 12 : 11,
      gradient: true,
      gradientIntensity: isVM ? 0.65 : 0.4,
    },
    hexagon: {
      baseSize: isVM ? 13 : 11,
      minSize: isVM ? 8 : 7,
      // VM max is deliberately larger than WM/SWM so anchor nodes, which
      // accumulate one edge per KA in the batch, read as clear hubs. A
      // typical anchor ties to 8–20 entities and pops out visually.
      maxSize: isVM ? 42 : 28,
      scaleWithDegree: true,
    },
    focus: { maxNodes: 3000, hops: 999 },
  };
}

export function getDescription(e: MemoryEntity): string | null {
  const descPreds = ['http://schema.org/description', 'http://schema.org/text'];
  for (const p of descPreds) {
    const v = e.properties.get(p);
    if (v?.[0]) return v[0];
  }
  return null;
}

/**
 * Returns the strict N-hop neighbourhood around `entityUri`: every triple
 * whose subject AND object both sit inside the visited set after `hops`
 * BFS expansions from the focal entity. Edges that would dangle from a
 * frontier node to a node (N+1) hops out are deliberately excluded —
 * otherwise rendering pulls in nodes that have no visible path back to
 * the focal entity, producing visually disconnected components in the
 * detail graph. If you need the loose "edge cut" semantics (frontier
 * node ↔ outside node), don't reuse this — define a separate helper
 * with clear name + JSDoc so the two semantics stay distinguishable.
 */
export function neighborhoodTriples(entityUri: string, allTriples: Triple[], hops: number = 2): Triple[] {
  // Canonicalise both sides of the comparison: `entityUri` is the
  // canonical form (`MemoryEntity.uri`) but `allTriples` keeps raw
  // daemon strings, which can ship wrapped as `<urn:...>`. A bare
  // entity URI would miss wrapped-IRI rows that the entity-detail
  // Triples tab + KADetailView header (now canonicalised) include —
  // the graph pane right below would silently drop them.
  const canonicalSubject = (t: Triple) => canonicalEntityUri(t.subject);
  const canonicalObject = (t: Triple) => canonicalEntityUri(t.object);
  const visited = new Set<string>([entityUri]);
  let frontier = new Set<string>([entityUri]);

  for (let i = 0; i < hops; i++) {
    const nextFrontier = new Set<string>();
    for (const t of allTriples) {
      const s = canonicalSubject(t);
      const o = canonicalObject(t);
      if (frontier.has(s) && !visited.has(o)) {
        nextFrontier.add(o);
      }
      if (frontier.has(o) && !visited.has(s)) {
        nextFrontier.add(s);
      }
    }
    for (const u of nextFrontier) visited.add(u);
    frontier = nextFrontier;
    if (frontier.size === 0) break;
  }

  return allTriples.filter(t => visited.has(canonicalSubject(t)) && visited.has(canonicalObject(t)));
}

export function matchesSearch(e: MemoryEntity, q: string): boolean {
  const lower = q.toLowerCase();
  if (e.label.toLowerCase().includes(lower)) return true;
  if (e.uri.toLowerCase().includes(lower)) return true;
  for (const t of e.types) if (shortType(t).toLowerCase().includes(lower)) return true;
  for (const [, vals] of e.properties) {
    for (const v of vals) if (v.toLowerCase().includes(lower)) return true;
  }
  for (const c of e.connections) if (c.targetLabel.toLowerCase().includes(lower)) return true;
  return false;
}

export function humanizeLabel(entity: MemoryEntity | undefined, uri: string): string {
  if (entity) return entity.label;
  const slash = uri.lastIndexOf('/');
  const hash = uri.lastIndexOf('#');
  const colon = uri.lastIndexOf(':');
  const cut = Math.max(slash, hash, colon);
  const tail = cut >= 0 ? uri.slice(cut + 1) : uri;
  const decoded = (() => {
    try { return decodeURIComponent(tail); }
    catch { return tail; }
  })();
  if (/^urn:dkg:extraction:[^\s]+$/i.test(uri)) {
    const short = decoded.replace(/-/g, '').replace(/_+/g, ' ').slice(0, 12).trim();
    return short ? `Extraction ${short}` : 'Extraction';
  }
  return decoded || uri;
}

// ─── Layer Switcher Bar ──────────────────────────────────────

// Tight pure mirror of `components.tsx::isResourceNode` — kept here so
// the residue filter below stays in one file and doesn't create a
// circular import. Literal-valued triples (`"..."`, blank/whitespace,
// non-IRI tokens) return false; resource-shaped values return true.
function isResourceObject(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('"')) return false;
  if (trimmed.startsWith('_:')) return true;
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) return true;
  if (/\s/.test(trimmed)) return false;
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed);
}

/**
 * Admission predicate for sub-graph-scoped triple selectors. PR #772
 * sweep 1 Bug A locked the three-rule shape on `scopedTriples`; Task #19
 * surfaced the same lesson at `singleLayerPanelTriples` (the two
 * selectors had parallel inline copies, the second never picked up the
 * Bug A fix, the leakage re-appeared on a different surface). Extracted
 * here so the next routing change stays consistent across both
 * consumers — and any future third consumer.
 *
 * Rules (in order):
 *   1. Tagged triple → routes to the exact slug (named branch only;
 *      Root carries no tagged triples by definition).
 *   2. Tagged triple with a non-matching slug → REJECTED, even if an
 *      endpoint is shared with this scope. An entity in multiple
 *      sub-graphs is shared territory, not a broadcast channel.
 *   3. Untagged triple → admitted via endpoint-in-scope check. This is
 *      the post-promotion recovery branch — promoting an assertion
 *      erases the `subGraph` origin tag from the resulting SWM/VM
 *      triples; without rule 3 promoted entities lose their rdf:type,
 *      labels, literal properties, and cross-layer edges in named
 *      views.
 *
 * `requireResourceObject` toggles the object-side admission shape:
 *   - false (default — `scopedTriples` shape) — any object whose
 *     canonical URI is in scope admits, including literal-shaped
 *     orphans that happen to match a URI string. Matches the historical
 *     scopedTriples behavior.
 *   - true (`singleLayerPanelTriples` shape) — only resource-shaped
 *     objects admit; literals reach the panel via the subject-local
 *     property branch upstream of this predicate.
 */
export function admitTripleForScope(
  t: { subject: string; object: string; subGraph?: string | undefined },
  opts: {
    slug: string;
    isRoot: boolean;
    scopedUris: ReadonlySet<string>;
    requireResourceObject?: boolean;
  },
): boolean {
  if (!opts.isRoot && t.subGraph === opts.slug) return true;
  // Rule 2: explicit non-matching tag — reject regardless of endpoint
  // membership. This is the load-bearing exact-tag-routing rule from
  // PR #772 sweep 1 Bug A + Task #19.
  if (t.subGraph) return false;
  if (opts.scopedUris.has(t.subject)) return true;
  return opts.requireResourceObject
    ? (isResourceObject(t.object) && opts.scopedUris.has(t.object))
    : opts.scopedUris.has(t.object);
}

/**
 * GH #819 — canonical triple total across the whole project.
 *
 * Returns a single, deduplicated, residue-filtered set of triples that
 * every "aggregate triple count" surface in the UI should anchor on
 * (Overview Triples stat, SubGraphOverviewGrid subtitle, Root +
 * Named mini-card `tripleCount`, Dashboard per-CG and aggregate
 * totals). The pattern is the same shared-helper-with-different-
 * consumption shape S3 [#2/#7] established for `useLayerTriples` —
 * one source of truth, different read shapes per consumer.
 *
 * Single iteration over `memory.allTriples` applying three rules in
 * order:
 *
 *   1. Subject-side residue. If the subject's canonical
 *      `trustLevel` doesn't match the row's `layer`, the row may be
 *      residue (post-promote the daemon leaves the WM
 *      `/assertion/<addr>/<name>` graphs on disk; the WM rows keep
 *      coming back from `wmSparql` even after the entity has been
 *      promoted to SWM/VM). Carry the subject-mismatch flag forward
 *      and combine with the object check below.
 *
 *   2. Object-side residue — only when the object's canonical
 *      `trustLevel` ALSO disagrees with the row's `layer`. This is
 *      the key distinction from `useLayerTriples` (see its
 *      object-side residue branch — same canonicalised
 *      `objectEntity.trustLevel !== targetLayer` check, but ANDed
 *      with the subject mismatch here rather than ORed). The
 *      per-layer rule drops a mixed-layer edge whose object has
 *      moved past the requested layer, because per-layer tabs are
 *      tallying "facts canonically at this layer". The canonical
 *      total is summing across layers, so a mixed-layer edge (one
 *      endpoint still at `t.layer`) is a legitimate fact and stays.
 *      Only drop when BOTH endpoints have moved past — that's
 *      unambiguous residue.
 *
 *   3. Global canonical-SPO dedup. Same `(s,p,o)` in multiple named
 *      graphs (e.g. SWM cross-graph shipping — root SWM + per-sub-
 *      graph SWM) admits exactly once. Wrapped + bare variants of
 *      the same SPO collapse via `canonicalEntityUri()` on both
 *      subject and object.
 *
 * Orphan-entity pass-through: a triple whose subject isn't in the
 * entity map (literal orphans, class IRIs that only ever appear as
 * objects) admits unfiltered. Without the `subjectEntity &&` guard
 * rdf:type / class-IRI rows would silently drop and the canonical
 * total would miss them. Mirror of the same `subjectEntity &&`
 * guard `useLayerTriples` carries on its subject-side residue
 * check (see the matching `if (subjectEntity && ...)` pattern
 * there).
 *
 * Out of scope: this helper does NOT apply
 * `applyHeaviestSubjectsCap` (render-only; mini-card consumers
 * apply it downstream) and does NOT take an `entityScope` arg
 * (consumer-side responsibility — see `admitTripleForScope` for
 * the scope primitive). `total` is a convenience for count-only
 * consumers that don't need the underlying array.
 */
/**
 * Pure non-hook admission pass shared by `useCanonicalTriples`
 * (project-wide) and per-scope consumers (named-subgraph buckets,
 * Root mini-card). Applies the canonical residue rule + canonical-
 * SPO dedup to whatever triple slice the caller provides. The
 * dedup state lives PER CALL, so per-scope consumers get an
 * independent `(s,p,o)` namespace — same SPO that appears in two
 * different scopes (cross-membership entity referenced from both
 * alpha and beta sub-graphs) admits in each scope's call.
 *
 * Residue rule (matches `useCanonicalTriples`): drops a triple
 * only when BOTH endpoints have canonical `trustLevel`s
 * disagreeing with the row's `layer`. Mixed-layer edges (one
 * endpoint still at `t.layer`, e.g. a cross-layer reference) and
 * literal-object rows (object can't have moved, since literals
 * aren't entities) admit. Orphan subjects (no entity record) pass
 * through unfiltered — same `subjectEntity &&` guard as
 * `useLayerTriples`.
 *
 * GH #819 round 4 (Codex sweep 2 🔴 #5 + 🔴 #7) — extracted so
 * `triplesBySubGraph` per-bucket admission and Root card
 * derivation can share the canonical helper's row-level admission
 * rule WITHOUT sharing its global dedup namespace (which would
 * collide cross-scope SPOs).
 */
/**
 * GH #890 round 2 (Codex sweep 1 🟡 B) — row-level residue
 * predicates shared by `useLayerTriples`, `applyCanonicalAdmission`,
 * and `useMemoryCounts`. The triple-producing helpers and the
 * fused counter ran three hand-rolled copies of the same logic;
 * the #819 cycle had ~10 rule refinements and each had to be
 * propagated to every copy. Extracting these as exported pure
 * predicates makes the drop rule a single source of truth.
 *
 * `isSubjectResidue` — subject has moved past the row's layer.
 * `isObjectResourceResidue` — object is a resource AND has moved
 *   past the row's layer (literal objects always return false).
 * `isPerLayerResidue` — OR-rule (matches `useLayerTriples`):
 *   drop if either endpoint moved past `t.layer`.
 * `isCanonicalResidue` — AND-rule (matches
 *   `applyCanonicalAdmission`): drop only when BOTH endpoints
 *   moved past `t.layer`. Preserves mixed-layer edges as facts.
 */
export function isSubjectResidue(
  t: LayeredTriple,
  entities: ReadonlyMap<string, MemoryEntity>,
): boolean {
  const subj = entities.get(canonicalEntityUri(t.subject));
  return subj !== undefined && subj.trustLevel !== t.layer;
}

export function isObjectResourceResidue(
  t: LayeredTriple,
  entities: ReadonlyMap<string, MemoryEntity>,
): boolean {
  if (!isResourceObject(t.object)) return false;
  const obj = entities.get(canonicalEntityUri(t.object));
  return obj !== undefined && obj.trustLevel !== t.layer;
}

export function isPerLayerResidue(
  t: LayeredTriple,
  entities: ReadonlyMap<string, MemoryEntity>,
): boolean {
  return isSubjectResidue(t, entities) || isObjectResourceResidue(t, entities);
}

export function isCanonicalResidue(
  t: LayeredTriple,
  entities: ReadonlyMap<string, MemoryEntity>,
): boolean {
  return isSubjectResidue(t, entities) && isObjectResourceResidue(t, entities);
}

export function applyCanonicalAdmission(
  triples: readonly LayeredTriple[],
  entities: ReadonlyMap<string, MemoryEntity>,
): LayeredTriple[] {
  // GH #819 round 9 (Codex sweep 7 🔴 #16) — DESIGN NOTE.
  // On literal-object rows: ALL literal values admit (no
  // predicate-cardinality inference). Without metadata distinguishing
  // single-valued predicates (e.g. `rdfs:label`, `schema:name`) from
  // multi-valued ones (e.g. `skos:altLabel`, `dcat:keyword`,
  // `rdfs:seeAlso`), we can't tell "stale literal residue" from
  // "distinct multi-value fact". SPO dedup below collapses exact
  // matches; divergent literal values both admit.
  //
  // Trade-off: a single-valued predicate whose value changed on
  // promotion (e.g. `name "old"` at WM, `name "new"` at SWM with
  // the subject promoted) surfaces BOTH values until the daemon
  // GCs the lower-layer assertion. Round 7 attempted to drop
  // those as residue via a `(subject, predicate)` index, but
  // that over-reached into multi-valued predicates (sweep 7
  // finding #16 — a `(s, tag, "a")` WM row would silently lose
  // its `"a"` value when `(s, tag, "b")` was promoted to SWM).
  // Losing real multi-valued facts is worse than transiently
  // double-showing single-valued ones; the round 7 logic was
  // reverted.
  //
  // GH #890 round 2 — uses the shared `isCanonicalResidue`
  // predicate. Behavior identical to the prior inline check
  // (subject moved past `t.layer` AND object is a resource that
  // also moved past `t.layer`).
  const seen = new Set<string>();
  const out: LayeredTriple[] = [];
  for (const t of triples) {
    if (isCanonicalResidue(t, entities)) continue;
    const key = `${canonicalEntityUri(t.subject)}|${t.predicate}|${canonicalEntityUri(t.object)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

export function useCanonicalTriples(
  memory: ReturnType<typeof useMemoryEntities>,
): { triples: LayeredTriple[]; total: number } {
  return useMemo(() => {
    const out = applyCanonicalAdmission(memory.allTriples, memory.entities);
    return { triples: out, total: out.length };
  }, [memory.allTriples, memory.entities]);
}

/**
 * GH #881 (post-#847 follow-up) — fused single-pass count helper
 * for views that need all four counts (per-layer wm/swm/vm +
 * canonical total) in one shot. `DashboardView`'s `CgRow` and
 * `MemoryStackView` previously called `useLayerTriples` ×3 +
 * `useCanonicalTriples` ×1, doing 4 separate iterations over
 * `memory.allTriples` per row. On many-CG dashboards that adds up.
 *
 * Returns COUNTS only (not the underlying triple arrays); views
 * that need the actual triples should keep using `useLayerTriples`
 * / `useCanonicalTriples`. Inline per-bucket admission rules
 * mirror the source helpers exactly:
 *   - Per-layer (wm/swm/vm): only rows whose `t.layer` matches the
 *     bucket AND whose subject hasn't moved past the bucket AND
 *     whose resource-object (if any) hasn't moved past the bucket
 *     (`useLayerTriples` OR-rule). Per-layer SPO dedup.
 *   - Canonical: subject-and-object-both-moved residue drop only
 *     (`applyCanonicalAdmission` AND-rule). Global SPO dedup
 *     across all layers.
 *
 * Contract from `DashboardView.tsx`: `wm + swm + vm ≤ total`.
 * Gap = mixed-layer edges canonical keeps but per-layer slices
 * drop (subject moved past `t.layer`, object still at `t.layer` →
 * canonical AND-rule keeps, per-layer OR-rule drops).
 */
export function useMemoryCounts(
  memory: ReturnType<typeof useMemoryEntities>,
): { wm: number; swm: number; vm: number; canonical: number } {
  return useMemo(() => {
    const seenWm = new Set<string>();
    const seenSwm = new Set<string>();
    const seenVm = new Set<string>();
    const seenCanonical = new Set<string>();
    let wm = 0, swm = 0, vm = 0, canonical = 0;
    // GH #890 round 2 — drop predicates come from the shared
    // helpers (`isCanonicalResidue` / `isPerLayerResidue`). Same
    // single source of truth `applyCanonicalAdmission` and
    // `useLayerTriples` consume.
    for (const t of memory.allTriples) {
      const key = `${canonicalEntityUri(t.subject)}|${t.predicate}|${canonicalEntityUri(t.object)}`;

      if (!isCanonicalResidue(t, memory.entities) && !seenCanonical.has(key)) {
        seenCanonical.add(key);
        canonical++;
      }

      if (!isPerLayerResidue(t, memory.entities)) {
        if (t.layer === 'working' && !seenWm.has(key)) {
          seenWm.add(key);
          wm++;
        } else if (t.layer === 'shared' && !seenSwm.has(key)) {
          seenSwm.add(key);
          swm++;
        } else if (t.layer === 'verified' && !seenVm.has(key)) {
          seenVm.add(key);
          vm++;
        }
      }
    }
    return { wm, swm, vm, canonical };
  }, [memory.allTriples, memory.entities]);
}

export function useLayerTriples(memory: ReturnType<typeof useMemoryEntities>, layer: 'wm' | 'swm' | 'vm'): Triple[] {
  const targetLayer = LAYER_CONFIG[layer].trustLevel;
  return useMemo(() => {
    const seen = new Set<string>();
    const out: Triple[] = [];
    for (const t of memory.allTriples) {
      if (t.layer !== targetLayer) continue;
      // GH #890 round 2 — per-layer drop check delegated to the
      // shared `isPerLayerResidue` predicate (OR-rule: drop if
      // subject OR resource-object has moved past `t.layer`).
      // Since the layer-mismatch filter above already enforces
      // `t.layer === targetLayer`, the predicate's `t.layer`
      // comparison is equivalent to comparing against `targetLayer`.
      //
      // Rule rationale (preserved from the prior inline checks):
      // (1) Subject residue — post-promote the daemon leaves the
      //     WM `/assertion/<addr>/<name>` graphs on disk so a
      //     promoted entity's WM triples keep coming back. Drop
      //     them on this layer's tally.
      // (2) Object resource residue — Issue-A fix: a WM triple
      //     `wm-A relatesTo swm-B` (B promoted) would otherwise
      //     leak the promoted URI as a phantom node and inflate
      //     the count.
      // Literal orphans (no entity record) and literal objects
      // pass through unfiltered — same behavior as the prior
      // inline checks.
      if (isPerLayerResidue(t, memory.entities)) continue;
      // Canonicalise the dedup key so wrapped/bare duplicates of the
      // same `(s,p,o)` collapse — mirrors `dedupeTriplesBySpo` in
      // `ProjectView.tsx` and `buildEntities`' per-entity SPO key.
      // Without this the layer header / graph counts a wrapped-IRI
      // duplicate row twice while the KADetailView Triples tab
      // (canonicalised) shows it once.
      const key = `${canonicalEntityUri(t.subject)}|${t.predicate}|${canonicalEntityUri(t.object)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(t);
    }
    return out;
  }, [memory.allTriples, memory.entities, targetLayer]);
}

const RDF_TYPE_URI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
function isRdfType(predicate: string): boolean {
  // Match the wrapped/unwrapped + whitespace tolerance used elsewhere
  // (see `splitGraphTriplesForShelf::graphNodeKey`); raw equality
  // would let a `<rdf:type>` predicate slip past this guard.
  const trimmed = predicate.trim();
  const unwrapped = trimmed.startsWith('<') && trimmed.endsWith('>')
    ? trimmed.slice(1, -1)
    : trimmed;
  return unwrapped === RDF_TYPE_URI;
}

/**
 * Task #25 — graph-render-side entity filter. Used by `LayerGraphPanel`
 * just before `RdfGraph`. Drops resource→resource edges whose object
 * isn't in the layer's `entityList` membership (same rule the Entities
 * tab uses: `e.types.length > 0 || e.properties.size > 0 || e.connections.length > 0`).
 * Pure-object URIs — vocabulary constants (`cbv:BizStep-packing`),
 * IPFS file refs (`ipfs://...`), DID identity refs (`did:...`),
 * blank-node compound-property anchors — drop uniformly. If the
 * object IS a first-class entity in the layer (e.g. a DID with its
 * own rdf:type), the edge is kept.
 *
 * Lives in `helpers.ts` (not `components.tsx`) so it stays pure and
 * unit-testable without rendering. `rdf:type` is exempt: class IRIs
 * aren't entities but the triple is needed for `classColors`, and
 * the downstream `splitGraphTriplesForShelf` rdf:type guard already
 * prevents the class IRI from becoming a canvas node.
 *
 * `entityUris` is the set of canonical URIs of entities in the
 * **layer's** entityList — i.e. callers should pass
 * `memory.entityList.filter(e => e.trustLevel === layer.trustLevel)`
 * mapped to canonical URIs. (`LayerGraphPanel` already has the layer
 * to do that filtering with.)
 */
export function filterTriplesToEntities(
  triples: Triple[],
  entityUris: ReadonlySet<string>,
  options?: { focalSubjects?: ReadonlySet<string> },
): Triple[] {
  const out: Triple[] = [];
  const focal = options?.focalSubjects;
  for (const t of triples) {
    // Subject-side check (Codex EwIbn): keep only triples whose subject
    // is a real entity per the entityList membership rule. In practice
    // every subject of a triple is in entityList (it has at least one
    // type/property/connection), but a scoped entityUris (per-sub-graph,
    // KADetailView with allEntities filtered down, etc.) can have
    // subjects that aren't in the scope. Drop those. Callers can pass
    // `focalSubjects` to exempt subjects that must always render (e.g.
    // KADetailView's focal entity).
    const subjectCanonical = canonicalEntityUri(t.subject);
    if (!entityUris.has(subjectCanonical) && !focal?.has(subjectCanonical)) continue;
    // Object-side check (the original gate): drop resource→resource
    // edges where the object isn't a known entity. `rdf:type` is exempt
    // because class IRIs aren't entities but the triple is needed for
    // `classColors`; the downstream `splitGraphTriplesForShelf`
    // `rdf:type` guard prevents the class IRI from becoming a canvas
    // node anyway.
    if (isResourceObject(t.object)) {
      if (!isRdfType(t.predicate) && !entityUris.has(canonicalEntityUri(t.object))) continue;
    }
    out.push(t);
  }
  return out;
}

// ─── Assertions List (WM/SWM named graphs) ──────────────────

export const SOURCE_CONTENT_TYPE = 'http://dkg.io/ontology/sourceContentType';
export const MARKDOWN_FORM = 'http://dkg.io/ontology/markdownForm';
export const SOURCE_FILE = 'http://dkg.io/ontology/sourceFile';
export const DKG_SIZE = 'http://dkg.io/ontology/size';

export type KAPane = 'content' | 'triples' | 'graph';

export function formatTrailTimestamp(raw: string): string {
  const s = raw.replace(/^"|"$/g, '').replace(/^"(.+)"(?:@\w+|\^\^.+)?$/, '$1');
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) return s;
  return d.toLocaleString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
}

// ─── Sub-graph Overview Grid ─────────────────────────────────
// A bird's-eye "wall of graphs" — one miniature RdfGraph per registered
// sub-graph, displayed side-by-side. Each card inherits its color/icon/label
// from the project profile (SubGraphBinding), so the same component adapts
// to a code project, a research project, a book project, etc. without
// knowing anything about their ontologies.
//
// Data: the WM triples already carry a `subGraph` tag (see
// `useMemoryEntities`). We simply bucket them by slug and hand each bucket
// to a lightweight mini-graph. No extra network calls are made — the
// daemon's /api/sub-graph/list only supplies counts for the card header.

export function formatTimelineBucket(ym: string): string {
  const [y, m] = ym.split('-');
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const mi = Math.max(0, Math.min(11, parseInt(m, 10) - 1));
  return `${months[mi]} ${y}`;
}

// ─── SubGraphDetailView ──────────────────────────────────────
// Renders a sub-graph as a first-class page with the same Entities /
// Graph / (optional) Timeline / Documents tabs as the layer views. The
// layer axis becomes a secondary filter in the header via the mini
// pyramid chips; `profile:FilterChip` rows filter by predicate value;
// `profile:QueryCatalog` + `profile:SavedQuery` render grouped SPARQL
// pills that narrow the entity list.
export type SubGraphTab = 'items' | 'graph' | 'timeline' | 'docs';

export type SubGraphEntitySort = 'created-desc' | 'created-asc' | 'triples' | 'label';

export function entityTimestamp(e: MemoryEntity, predicate: string): number | null {
  const vals = e.properties.get(predicate);
  const raw = vals?.[0];
  if (!raw) return null;
  const cleaned = raw
    .replace(/^"|"$/g, '')
    .replace(/^"(.+)"(?:@\w+|\^\^.+)?$/, '$1');
  const t = Date.parse(cleaned);
  return Number.isNaN(t) ? null : t;
}

/** Compact relative-time formatter for entity cards. Follows the
 *  conventions most chat / activity feeds use: "now" / "2m" / "3h" /
 *  "5d" / falls back to ISO date for anything older than 30 days. */
export function formatRelativeTime(ts: number): string {
  const diffMs = Date.now() - ts;
  if (diffMs < 0) return 'just now';
  const sec = Math.floor(diffMs / 1000);
  if (sec < 45) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  // Older than a month — show the date so it's still useful at a glance.
  return new Date(ts).toISOString().slice(0, 10);
}
