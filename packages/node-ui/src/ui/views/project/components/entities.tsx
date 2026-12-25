import React, { useMemo } from 'react';
import type { ReactNode } from 'react';
import { encodeDocTabId, resolveDocRef } from '../../../lib/doc-tab-id.js';
import { useMemoryEntities, type TrustLevel, type MemoryEntity, type Triple } from '../../../hooks/useMemoryEntities.js';
import { useVmReceiptSummary } from '../../../hooks/useVmReceiptSummary.js';
import { buildVmFacts, vmSubjectsOf } from '../vm-facts.js';
import { useProjectProfileContext } from '../../../hooks/useProjectProfile.js';
import { useAgentsContext } from '../../../hooks/useAgents.js';
import { AgentChip } from '../../../components/AgentChip.js';
import { chooseTab as openTab } from '../../../lib/shellNavigation.js';
import type { SwmAttributionsResult } from '../../../hooks/useSwmAttributions.js';
import { LayerGlyph, StatusGlyph } from '../../../components/ds/Badge.js';
import { LAYER_CONFIG, VM_TRIPLE_STAT, SOURCE_CONTENT_TYPE, MARKDOWN_FORM, SOURCE_FILE, DKG_SIZE, entityAuthorUri, entityMeta, layerNoun, useLayerTriples, entityTimestamp, formatRelativeTime, type LayerContentTab } from '../helpers.js';
import { EmptyState, StatStrip, toneForLayer } from '../../../components/ContextGraphPrimitives.js';
import { LayerGraphPanel } from './graph.js';
import { LayerReadState, LayerWidgetStrip, unreadState, type ReadMemory } from './layer-widgets.js';
import { AssertionsList } from './assertions.js';
import { Badge, LayerBadge } from '../../../components/ds/Badge.js';
import { kindColorForType } from '../../../entity-kind-colors.js';
import { humanizeTypeName } from '../../../lib/formatLabels.js';
import { FileText } from 'lucide-react';
import { formatDateTime, formatNumber } from '../../../lib/format.js';

export { AssertionsList } from './assertions.js';

// ─── Enhanced Entity list (sorted by triple count, with type pill) ──────

const TRUST_BADGE_CONFIG: Record<TrustLevel, { layerKey: 'wm' | 'swm' | 'vm'; label: string }> = {
  working:  { layerKey: 'wm',  label: 'Working'  },
  shared:   { layerKey: 'swm', label: 'Shared'   },
  verified: { layerKey: 'vm',  label: 'Verifiable' },
};

const QUERY_CATALOG_CONFIGURATION_TYPES = new Set([
  'http://dkg.io/ontology/profile/QueryCatalog',
  'http://dkg.io/ontology/profile/SavedQuery',
]);

/** Query-catalog entities are opt-in configuration UI, not implicit bulk lifecycle targets. */
export function isQueryCatalogConfigurationEntity(entity: MemoryEntity): boolean {
  return entity.types.some(type => QUERY_CATALOG_CONFIGURATION_TYPES.has(type));
}

/**
 * What an entity list covers. One memory layer (a WM/SWM/VM tab): every row
 * carries that layer's badge. Several layers (a sub-graph): each row shows
 * its own entity's layer, and the empty state shows `emptyIcon`.
 */
type EntityListScope =
  | { layerKey: 'wm' | 'swm' | 'vm'; emptyIcon?: never }
  | { layerKey?: undefined; emptyIcon: ReactNode };

/** The notice for a tab with nothing to show, when one of `levels` was not read. */
export function unreadNotice(memory: ReadMemory, levels: ReadonlySet<TrustLevel>): React.ReactElement | undefined {
  for (const state of ['loading', 'unavailable'] as const) {
    const layer = (['wm', 'swm', 'vm'] as const)
      .find(key => levels.has(LAYER_CONFIG[key].trustLevel) && unreadState(memory, key) === state);
    if (layer) {
      return (
        <div className="v10-docs-placeholder v10-layer-empty-shell v10-layer-empty-fill">
          <LayerReadState layer={layer} state={state} memory={memory} />
        </div>
      );
    }
  }
  return undefined;
}

export function EntityList({
  entities,
  layerKey,
  emptyIcon,
  onSelectEntity,
  onOpenAgent,
  externallySorted = false,
  sortLabel,
  headerExtra,
  timestampPredicate,
  unread,
}: EntityListScope & {
  entities: MemoryEntity[];
  onSelectEntity: (uri: string) => void;
  onOpenAgent?: (uri: string) => void;
  /** Skip the internal triple-count sort — caller already ordered `entities`. */
  externallySorted?: boolean;
  /** Hint text shown next to the count (e.g. "newest first"). Defaults to
   *  "sorted by triples" when the list does its own sort. */
  sortLabel?: string;
  /** Optional control element rendered to the right of the count
   *  (e.g. a `<select>` for sort mode). */
  headerExtra?: ReactNode;
  /** Predicate (e.g. dcterms:created) whose object value should be rendered
   *  as a relative timestamp on each entity card. Pass `binding.timelinePredicate`
   *  for sub-graphs that have one. */
  timestampPredicate?: string;
  /** Shown instead of the empty state when the entities were not read. */
  unread?: React.ReactElement;
}) {
  const profile = useProjectProfileContext();
  const agents = useAgentsContext();
  // A cross-layer list counts entities: only a Verifiable Memory tab says Knowledge Assets.
  const nounFor = (count: number) => (layerKey ? layerNoun(layerKey, count) : count === 1 ? 'Entity' : 'Entities').toLowerCase();
  const noun = nounFor(entities.length);
  const sorted = useMemo(() => {
    if (externallySorted) return entities;
    const copy = [...entities];
    copy.sort((a, b) => {
      const aCount = a.tripleCount ?? 0;
      const bCount = b.tripleCount ?? 0;
      return bCount - aCount;
    });
    return copy;
  }, [entities, externallySorted]);

  if (entities.length === 0) {
    return unread ?? (
      <div className="v10-entity-list empty">
        <EmptyState
          compact
          tone={layerKey ? toneForLayer(layerKey) : 'neutral'}
          icon={layerKey ? <LayerGlyph layer={layerKey} /> : emptyIcon}
          title={`No ${nounFor(2)} yet`}
          description={`This view will fill when matching ${nounFor(2)} are available.`}
        />
      </div>
    );
  }

  const hint = sortLabel ?? (externallySorted ? 'click to open' : 'sorted by triples, click to open');

  return (
    <div className="v10-entity-list">
      <div className="v10-entity-list-header">
        <span className="v10-entity-list-count">{sorted.length} {noun}</span>
        <span className="v10-entity-list-hint">{hint}</span>
        {headerExtra && <span className="v10-entity-list-extra">{headerExtra}</span>}
      </div>
      {sorted.map(e => {
        const { icon, type } = entityMeta(e, profile);
        const tripleCount = e.tripleCount ?? 0;
        const authorUri = entityAuthorUri(e);
        const author = authorUri ? agents?.get(authorUri) : null;
        const ts = timestampPredicate ? entityTimestamp(e, timestampPredicate) : null;
        return (
          <div
            key={e.uri}
            className="v10-entity-card"
            onClick={(ev) => { ev.stopPropagation(); onSelectEntity(e.uri); }}
          >
            <span className="v10-entity-card-icon">{icon}</span>
            <div className="v10-entity-card-main">
              <button type="button" className="v10-entity-card-title ds-row-open">{e.label}</button>
              <div className="v10-entity-card-meta">
                {(author || authorUri) && (
                  <AgentChip
                    agent={author ?? undefined}
                    fallbackUri={authorUri ?? undefined}
                    size="sm"
                    onOpenAgent={onOpenAgent}
                  />
                )}
                {type && type !== 'Entity' && (
                  <Badge tone="kind" size="sm" kindColor={e.types.map(t => kindColorForType(t)).find(Boolean) ?? undefined} className="v10-entity-type-pill">{humanizeTypeName(type)}</Badge>
                )}
                {ts != null && (
                  <span
                    className="v10-entity-card-timestamp"
                    title={formatDateTime(ts)}
                  >
                    {formatRelativeTime(ts)}
                  </span>
                )}
                <span className="v10-entity-card-triples">{tripleCount} triples</span>
              </div>
            </div>
            {(() => {
              const badge = layerKey
                ? { layerKey, label: LAYER_CONFIG[layerKey].trustLabel }
                : TRUST_BADGE_CONFIG[e.trustLevel];
              return (
                <LayerBadge layer={badge.layerKey} label={badge.label} size="sm" className={`v10-trust-badge ${badge.layerKey}`} title={layerKey ? undefined : `${badge.label} Memory`} />
              );
            })()}
          </div>
        );
      })}
    </div>
  );
}

// ─── Shared LayerContent (tabs + bodies, used by both inline strip and full page) ──
// (LayerContentTab is declared at the top of the file.)

export function LayerContent({
  layer,
  entities,
  tripleCount,
  layerTriples,
  contextGraphId,
  memory,
  activeTab,
  onTabChange,
  onSelectEntity,
  onNodeClick,
  footer,
  swmAttribution,
  showQueryCatalog = false,
  onShowQueryCatalogChange,
}: {
  layer: 'wm' | 'swm' | 'vm';
  entities: MemoryEntity[];
  tripleCount: number;
  layerTriples: Triple[];
  contextGraphId: string;
  memory: ReturnType<typeof useMemoryEntities>;
  activeTab: LayerContentTab;
  onTabChange: (tab: LayerContentTab) => void;
  onSelectEntity: (uri: string) => void;
  onNodeClick?: (node: any) => void;
  footer?: React.ReactNode;
  /** Codex Code6 (PR #656) — optional shared SWM attribution result
   *  hoisted from a common parent (`ProjectView`). Passes straight
   *  through to `LayerGraphPanel` to avoid a duplicate SPARQL query
   *  when the same data is already loaded for the Overview feed. */
  swmAttribution?: SwmAttributionsResult;
  /** Opt-in visibility for the query-catalog KA stored in the reserved meta subgraph. */
  showQueryCatalog?: boolean;
  onShowQueryCatalogChange?: (show: boolean) => void;
}) {
  const itemsLabel = layerNoun(layer, 2);
  // The visibility checkbox is presentation-only. Catalog KAs remain
  // shareable/publishable through their explicit assertion-row action, but
  // revealing them must not widen the existing bulk mutation CTA.
  const bulkActionEntityCount = useMemo(
    () => entities.filter(entity => !isQueryCatalogConfigurationEntity(entity)).length,
    [entities],
  );
  // A layer that shows nothing while it is read, or after a read that failed, is not known to be empty.
  const unread = entities.length > 0 ? undefined : unreadState(memory, layer);
  const isEmptyVerifiableMemory = layer === 'vm' && !unread && entities.length === 0;
  const entityCount = memory.counts[layer];

  const handleTab = (tab: LayerContentTab) => (e: React.MouseEvent) => {
    e.stopPropagation();
    onTabChange(tab);
  };

  const notice = unread && unreadNotice(memory, new Set([LAYER_CONFIG[layer].trustLevel]));

  return (
    <>
      <div className="v10-layer-expand-tabs">
        <button
          className={`v10-layer-expand-tab ds-tab ${activeTab === 'items' ? 'active' : ''}`}
          onClick={handleTab('items')}
        >{itemsLabel}</button>
        {layer !== 'vm' && (
          <button
            className={`v10-layer-expand-tab ds-tab ${activeTab === 'assertions' ? 'active' : ''}`}
            onClick={handleTab('assertions')}
          >Assertions</button>
        )}
        <button
          className={`v10-layer-expand-tab ds-tab ${activeTab === 'graph' ? 'active' : ''}`}
          onClick={handleTab('graph')}
        >Graph</button>
        <button
          className={`v10-layer-expand-tab ds-tab ${activeTab === 'docs' ? 'active' : ''}`}
          onClick={handleTab('docs')}
        >Documents</button>
        {layer !== 'vm' && onShowQueryCatalogChange && (
          <label className="v10-query-catalog-visibility">
            <input
              type="checkbox"
              checked={showQueryCatalog}
              onChange={(event) => onShowQueryCatalogChange(event.target.checked)}
            />
            <span>Show query catalog</span>
          </label>
        )}
      </div>

      {activeTab === 'items' && (
        <div className="v10-layer-expand-body entities-tab" data-cg-scroll-key={`layer:${layer}:items`}>
          {layer === 'vm' && !unread && (
            <VerifiableMemoryHeroBanner
              entities={entities}
              vmTriples={layerTriples}
              contextGraphId={contextGraphId}
            />
          )}
          {!isEmptyVerifiableMemory && (
            <>
              <LayerWidgetStrip
                // Its promote/publish result belongs to this layer of this graph.
                key={`${contextGraphId}:${layer}`}
                layer={layer}
                entities={entities}
                entityCount={entityCount}
                actionEntityCount={bulkActionEntityCount}
                tripleCount={tripleCount}
                contextGraphId={contextGraphId}
                onComplete={memory.refresh}
                readState={unread}
                memory={memory}
              />
              {!unread && (
                <EntityList
                  entities={entities}
                  layerKey={layer}
                  onSelectEntity={onSelectEntity}
                />
              )}
            </>
          )}
          {footer}
        </div>
      )}

      {activeTab === 'assertions' && layer !== 'vm' && (
        <div className="v10-layer-expand-body full-width">
          <AssertionsList
            contextGraphId={contextGraphId}
            layer={layer}
            includeQueryCatalog={showQueryCatalog}
            onComplete={memory.refresh}
            scrollKey={`layer:${layer}:assertions`}
          />
        </div>
      )}

      {activeTab === 'graph' && (
        <div className="v10-layer-expand-body full-width" data-cg-scroll-key={`layer:${layer}:graph`}>
          <LayerGraphPanel
            layer={layer}
            unread={notice}
            triples={layerTriples}
            onNodeClick={onNodeClick}
            contextGraphId={contextGraphId}
            swmAttribution={layer === 'swm' ? swmAttribution : undefined}
            layerEntities={entities}
          />
        </div>
      )}

      {activeTab === 'docs' && (
        <div className="v10-layer-expand-body full-width">
          <DocumentsList
            unread={notice}
            entities={entities}
            contextGraphId={contextGraphId}
            scrollKey={`layer:${layer}:docs`}
          />
        </div>
      )}
    </>
  );
}

// ─── Verifiable Memory Hero Banner ──────────────────────────────
// Sits at the top of the VM tab's "Knowledge Assets" view. Pulls together
// the DKG "secret sauce" into a compact visual: anchoring, consensus,
// agent identity — the verifiability elements that justify the VM's cost.
const VM_BADGE_TIP = 'Verifiable Memory: Knowledge Assets published to the DKG chain, signed by the publishing agent, and tamper-evident via content hashes.';

function VmHeroFacts({ entities, vmTriples, contextGraphId }: { entities: MemoryEntity[]; vmTriples: Triple[]; contextGraphId: string }) {
  const { summary, loading, error } = useVmReceiptSummary(contextGraphId);
  const vmSubjects = useMemo(() => vmSubjectsOf(vmTriples), [vmTriples]);
  const facts = useMemo(() => buildVmFacts(entities, summary, { loading, error }, vmSubjects), [entities, summary, loading, error, vmSubjects]);
  return (
    <dl className="v10-vm-hero-facts" aria-label="Verifiable Memory facts for this context graph">
      {facts.map(f => (
        <div key={f.id} className={`v10-vm-hero-fact tone-${f.tone}`} title={f.tooltip} data-fact={f.id}>
          <dt>{f.label}</dt>
          <dd>{f.value}{f.tone === 'warn' ? <span role="img" aria-label="needs attention" className="v10-vm-hero-fact-icon"><StatusGlyph tone="warning" /></span> : null}</dd>
        </div>
      ))}
    </dl>
  );
}

export function VerifiableMemoryHeroBanner({ entities, vmTriples, contextGraphId }: {
  entities: MemoryEntity[];
  /** Verifiable Memory's own triples (the layer view's triples). */
  vmTriples: Triple[];
  contextGraphId: string;
}) {
  const tripleCount = vmTriples.length;
  const totalAssets = entities.length;
  const typeSet = new Set<string>();
  for (const e of entities) for (const t of e.types) typeSet.add(t);
  const typeCount = typeSet.size;

  if (totalAssets === 0) {
    return (
      <div className="v10-vm-hero ds-card v10-vm-hero-empty">
        <div className="v10-vm-hero-title">
          <LayerBadge layer="vm" label="Verifiable Memory" className="v10-vm-hero-badge" />
          <div className="v10-vm-hero-heading">
            <span className="v10-vm-hero-headline">Nothing published yet</span>
            <span className="v10-vm-hero-context" title={contextGraphId}>
              Context graph: {contextGraphId}
            </span>
          </div>
        </div>
        <EmptyState
          compact
          className="v10-vm-empty-state"
          tone="vm"
          icon={<LayerGlyph layer="vm" />}
          title="No Knowledge Assets yet."
          description="Publish complete Knowledge Assets from Shared Working Memory to verify them on-chain."
        />
      </div>
    );
  }

  return (
    <div className="v10-vm-hero ds-card">
      <div className="v10-vm-hero-title">
        <LayerBadge layer="vm" label="Verifiable Memory" className="v10-vm-hero-badge" title={VM_BADGE_TIP} />
        <div className="v10-vm-hero-heading">
          <span className="v10-vm-hero-headline">Anchored on-chain and cryptographically signed.</span>
          <span className="v10-vm-hero-context" title={contextGraphId}>
            Context graph: {contextGraphId}
          </span>
        </div>
      </div>
      <StatStrip
        className="v10-vm-hero-stats"
        layer="vm"
        items={[
          { id: 'assets', value: totalAssets, label: 'Knowledge Assets' },
          { id: 'triples', value: formatNumber(tripleCount), ...VM_TRIPLE_STAT },
          { id: 'types', value: typeCount, label: 'Entity types' },
        ]}
      />
      <VmHeroFacts entities={entities} vmTriples={vmTriples} contextGraphId={contextGraphId} />
    </div>
  );
}

export function LayerDetailView({
  layer,
  memory,
  onNodeClick,
  onSelectEntity,
  contextGraphId,
  activeTab,
  onTabChange,
  swmAttribution,
  showQueryCatalog = false,
  onShowQueryCatalogChange,
}: {
  layer: 'wm' | 'swm' | 'vm';
  memory: ReturnType<typeof useMemoryEntities>;
  onNodeClick: (node: any) => void;
  onSelectEntity: (uri: string) => void;
  contextGraphId: string;
  activeTab: LayerContentTab;
  onTabChange: (tab: LayerContentTab) => void;
  /** Codex Code6 (PR #656) — pass-through of the parent's shared
   *  SWM attribution result. */
  swmAttribution?: SwmAttributionsResult;
  showQueryCatalog?: boolean;
  onShowQueryCatalogChange?: (show: boolean) => void;
}) {
  const config = LAYER_CONFIG[layer];
  // No wrapper here: `LayerGraphPanel` already injects `trustLayer:
  // nodeLayerContext` (which resolves to `layer` in this path) on every
  // node click; re-wrapping would double-inject the same value.

  const entities = useMemo(
    () => memory.entityList.filter(e => e.trustLevel === config.trustLevel),
    [memory.entityList, config.trustLevel],
  );
  const layerTriples = useLayerTriples(memory, layer);

  return (
    <div className="v10-layer-detail">
      <div className="v10-layer-detail-header">
        <span className={`v10-layer-detail-icon v10-layer-tone-text layer-tone-${layer}`}><LayerGlyph layer={layer} /></span>
        <div>
          <div className="v10-layer-detail-title">{config.title}</div>
          <div className="v10-layer-detail-desc">{config.desc}</div>
        </div>
        <div className="v10-layer-detail-actions" />
      </div>
      <div className="v10-layer-detail-body">
        <LayerContent
          layer={layer}
          entities={entities}
          tripleCount={layerTriples.length}
          layerTriples={layerTriples}
          contextGraphId={contextGraphId}
          memory={memory}
          activeTab={activeTab}
          onTabChange={onTabChange}
          onSelectEntity={onSelectEntity}
          onNodeClick={onNodeClick}
          swmAttribution={swmAttribution}
          showQueryCatalog={showQueryCatalog}
          onShowQueryCatalogChange={onShowQueryCatalogChange}
        />
      </div>
    </div>
  );
}

// ─── Documents List ──────────────────────────────────────────


export function DocumentsList({
  entities,
  contextGraphId,
  scrollKey,
  unread,
}: {
  entities: MemoryEntity[];
  contextGraphId?: string;
  scrollKey?: string;
  /** Shown instead of the empty state when the documents were not read. */
  unread?: React.ReactElement;
}) {

  const docs = useMemo(() => {
    return entities.filter(e => e.properties.has(SOURCE_CONTENT_TYPE));
  }, [entities]);

  const handleOpenDoc = (e: MemoryEntity) => {
    // Tab id shape: `doc:<contextGraphId>|<fileRef>|<contentType>`. The `|`
    // delimiter mirrors the `agent:` tab convention; it cannot appear in a
    // `urn:dkg:file:keccak256:<hex>` ref, a context-graph id, or a MIME type,
    // so the decoder can split unambiguously. We keep the FULL file ref
    // (algorithm prefix intact) — stripping `keccak256:` would make the
    // daemon misread the digest as sha256 and 404. When no source file is
    // linked we encode the entity uri; the viewer detects the missing
    // `urn:dkg:file:` prefix and shows a friendly empty state.
    //
    // The content-type hint must describe the *chosen* ref, not the original
    // upload: for a converter-backed import (e.g. PDF → markdown intermediate)
    // the markdown-form ref holds markdown bytes while `sourceContentType` is
    // `application/pdf`. `resolveDocRef` returns `text/markdown` for the
    // markdown form and only forwards `sourceContentType` for the raw source.
    const markdownFormRef = e.connections.find(c => c.predicate === MARKDOWN_FORM)?.targetUri;
    const sourceFileRef = e.connections.find(c => c.predicate === SOURCE_FILE)?.targetUri;
    const sourceContentType = e.properties.get(SOURCE_CONTENT_TYPE)?.[0] ?? '';
    const { ref, contentType } = resolveDocRef(markdownFormRef, sourceFileRef, sourceContentType);
    openTab({
      id: encodeDocTabId(contextGraphId ?? '', ref ?? e.uri, contentType),
      label: e.label,
      closable: true,
    });
  };

  if (docs.length === 0) {
    return unread ?? (
      <div className="v10-docs-placeholder v10-layer-empty-shell v10-layer-empty-fill" data-cg-scroll-key={scrollKey}>
        <EmptyState
          compact
          title="No documents in this layer yet."
          description="Import a file to add document-backed entities."
        />
      </div>
    );
  }

  return (
    <div className="v10-layer-detail-content" data-cg-scroll-key={scrollKey}>
      <div className="v10-items-list">
        {docs.map(e => {
          const contentType = e.properties.get(SOURCE_CONTENT_TYPE)?.[0] ?? '';
          const fileRef = e.connections.find(c => c.predicate === MARKDOWN_FORM || c.predicate === SOURCE_FILE)?.targetUri;
          const fileEntity = fileRef ? entities.find(f => f.uri === fileRef) : undefined;
          const size = fileEntity?.properties.get(DKG_SIZE)?.[0] ?? e.properties.get(DKG_SIZE)?.[0];
          return (
            <div key={e.uri} className="v10-item-row" onClick={() => handleOpenDoc(e)}>
              <span className="v10-item-icon"><FileText size={14} /></span>
              <div className="v10-item-info">
                <button type="button" className="v10-item-name ds-row-open">{e.label}</button>
                <div className="v10-item-meta-row">
                  {contentType && <span className="v10-item-type">{contentType}</span>}
                  {size && <span className="v10-item-count">({Math.round(parseInt(size) / 1024)} KB)</span>}
                </div>
              </div>
              <button className="v10-item-promote-btn ds-btn ds-swm ds-sm" onClick={ev => { ev.stopPropagation(); handleOpenDoc(e); }}>Open →</button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── Provenance Bar ──────────────────────────────────────────
