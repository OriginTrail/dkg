import React, { useId, useMemo, useState, useCallback } from 'react';
import type { ReactNode } from 'react';
import { LayerGlyph } from '../../../components/ds/Badge.js';
import { listAssertions, promoteAssertion, describePromoteError, publishAssertionsToVm, type ConvictionCostCovered } from '../../../api.js';
import type { MemoryData, MemoryEntity } from '../../../hooks/useMemoryEntities.js';
import { useProjectProfileContext } from '../../../hooks/useProjectProfile.js';
import { entityMeta, layerNoun, LAYER_CONFIG, VM_TRIPLE_STAT } from '../helpers.js';
import { EmptyState, StatStrip, toneForLayer } from '../../../components/ContextGraphPrimitives.js';
import { useVmPublishGate } from '../../../pages/conviction/useVmPublishGate.js';
import { PublishEligibilityChipView } from '../../../pages/conviction/PublishEligibilityChip.js';
import { PcaPrimerLink } from '../../../pages/conviction/PcaPrimer.js';
import { DiscountAppliedBadge } from '../../../components/Pca/index.js';
import { X } from 'lucide-react';
import { RetryButton } from '../../../components/ds/RetryButton.js';
import { StatusGlyph } from '../../../components/ds/Badge.js';
import { failed, succeeded, type ActionOutcome } from '../../../lib/actionOutcome.js';
import { publishOutcome } from '../../../lib/publishOutcome.js';

// ─── Generative Widget Components ─────────────────────────────

export function GenWidget({ title, agent, footnote, dismissed, onDismiss, children }: {
  title: string;
  agent?: string;
  footnote?: string;
  dismissed?: boolean;
  onDismiss?: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className={`v10-gen-widget ds-card ${dismissed ? 'dissolved' : ''}`}>
      <div className="v10-gen-widget-header">
        <span className="v10-gen-widget-title">{title}</span>
        <div className="v10-gen-widget-right">
          {agent && (
            <span className="v10-gen-widget-agent">
              <span className="v10-gen-widget-agent-dot" />
              {agent}
            </span>
          )}
          {onDismiss && (
            <button type="button" className="ds-btn ds-ghost ds-sm ds-icon" onClick={onDismiss} aria-label="Dismiss"><X size={12} /></button>
          )}
        </div>
      </div>
      <div className="v10-gen-widget-body">{children}</div>
      {footnote && <div className="v10-gen-widget-footnote">{footnote}</div>}
    </div>
  );
}

export function TypeBreakdownWidget({ entities }: { entities: MemoryEntity[] }) {
  const profile = useProjectProfileContext();
  const breakdown = useMemo(() => {
    const counts = new Map<string, { icon: ReactNode; count: number }>();
    for (const e of entities) {
      const { icon, type } = entityMeta(e, profile);
      const existing = counts.get(type);
      if (existing) existing.count++;
      else counts.set(type, { icon, count: 1 });
    }
    return [...counts.entries()].sort((a, b) => b[1].count - a[1].count);
  }, [entities, profile]);

  if (breakdown.length < 2) return null;

  return (
    <GenWidget title="Entity types">
      <StatStrip
        compact
        items={breakdown.map(([type, { icon, count }]) => ({
          id: type,
          label: <>{icon} {type}</>,
          value: count,
        }))}
      />
    </GenWidget>
  );
}

export function LayerStatsWidget({ entities, entityCount, triples, layer }: {
  entities: MemoryEntity[];
  entityCount: number;
  triples: number;
  layer: 'wm' | 'swm' | 'vm';
}) {
  const docCount = useMemo(
    () => entities.filter(e => e.properties.has('http://dkg.io/ontology/sourceContentType')).length,
    [entities]
  );
  const totalConns = useMemo(
    () => entities.reduce((sum, e) => sum + e.connections.length, 0),
    [entities]
  );
  const avgConns = entities.length > 0 ? (totalConns / entities.length).toFixed(1) : '0';
  return (
    <GenWidget title="Layer stats">
      <StatStrip
        compact
        layer={layer}
        items={[
          { id: 'entities', label: layerNoun(layer, entityCount), value: entityCount },
          { id: 'triples', value: triples, ...(layer === 'vm' ? VM_TRIPLE_STAT : {
            label: 'Stored triples',
            tooltip: 'Sharing and publishing can change how many facts are stored, so counts won’t match between memory layers. This doesn’t mean anything is missing.',
          }) },
          { id: 'connections', label: 'Connections', value: totalConns },
          { id: 'avg', label: 'Avg. connections / entity', value: avgConns },
          ...(docCount > 0 ? [{ id: 'documents', label: 'Documents', value: docCount }] : []),
        ]}
      />
    </GenWidget>
  );
}


// ─── Shared layer-action scaffolding (promote + publish) ─────────────────────

/** A promote or publish result, with the discount confirmed for that very publish (B8).
 *  They are one value, so a later result can never keep an earlier badge. */
type LayerOutcome = ActionOutcome & { discount?: ConvictionCostCovered };

/**
 * The busy/outcome lifecycle shared by the promote and publish CTAs — STATE only.
 * `run(body, formatError)` clears state, executes the body (which returns its outcome,
 * or throws), and — in ONE place — sets the outcome AND mirrors it to `onResult`
 * (which the strip lifts into its own state so the "✓ Promoted N" feedback survives this
 * widget unmounting when the layer empties). `onComplete` fires on success. Error COPY is
 * owned by each caller via `formatError` (promote and publish word failures differently —
 * the runner stays generic and never leaks promote wording onto publish).
 */
function useLayerAction(
  onResult?: (outcome: LayerOutcome | null) => void,
  onComplete?: () => void,
) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<LayerOutcome | null>(null);

  const run = useCallback(
    async (body: () => Promise<LayerOutcome>, formatError: (err: unknown) => string) => {
      setBusy(true);
      setOutcome(null);
      // Completion follows the execution path: a body that resolves completed (with a
      // warning or not), one that throws did not. The tone only decides how it looks.
      let next: LayerOutcome;
      let completed = false;
      try {
        next = await body();
        completed = true;
      } catch (err) {
        next = failed(formatError(err));
      } finally {
        setBusy(false);
      }
      setOutcome(next);
      onResult?.(next);
      if (completed) onComplete?.();
    },
    [onResult, onComplete],
  );

  return { busy, outcome, run };
}

/** One promote/publish outcome line. #1464 — a failure renders under a DISTINCT testid so it
 *  can't be mistaken for a successful result by a testid-agnostic reader (the mask that hid the
 *  promote failure). A discounted publish has its badge (B8) under the line. */
function LayerActionFeedback({ outcome }: { outcome: LayerOutcome }) {
  return (
    <>
      <div
        data-testid={outcome.tone === 'danger' ? 'layer-action-error' : 'layer-action-result'}
        data-tone={outcome.tone}
        className="action-outcome v10-layer-action-result"
      >
        <StatusGlyph tone={outcome.tone} /> {outcome.text}
      </div>
      {/* The CONFIRMED discount (from the on-chain CostCovered event); renders nothing unless
          this publish drew on a PCA (#9). Distinct from the S5 predictive chip. */}
      <DiscountAppliedBadge convictionCostCovered={outcome.discount} />
    </>
  );
}

/** The GenWidget shell shared by the two CTAs: context line + result/error + optional
 *  extras (chip/gate) + the action button(s). */
function LayerActionShell({ title, footnote, context, outcome, extras, children }: {
  title: string;
  footnote: string;
  context: ReactNode;
  outcome: LayerOutcome | null;
  extras?: ReactNode;
  children: ReactNode;
}) {
  return (
    <GenWidget title={title} footnote={footnote}>
      <div className="v10-decision-context v10-decision-context-gap">{context}</div>
      {outcome && <LayerActionFeedback outcome={outcome} />}
      {extras}
      <div className="v10-decision-actions">{children}</div>
    </GenWidget>
  );
}

interface LayerActionProps {
  count: number;
  contextGraphId: string;
  onComplete?: () => void;
  /** Lift the latest outcome to the parent strip so it survives this widget
   * unmounting when the promoted/published layer empties (entityCount → 0). */
  onResult?: (outcome: LayerOutcome | null) => void;
}

/** WM → SWM bulk-promote CTA. Off-chain; never touches the PCA eligibility probe. */
export function PromoteWidget({ count, contextGraphId, onComplete, onResult }: LayerActionProps) {
  const { busy, outcome, run } = useLayerAction(onResult, onComplete);
  const promote = useCallback(() => {
    // Issue #864 — track the in-flight assertion so a mid-loop failure surfaces "<name>: …"
    // via describePromoteError; shared between the body and the promote error formatter.
    let currentAssertion: string | null = null;
    void run(
      async () => {
        // The share route seals and transfers each complete KA atomically. It is
        // off-chain, so no client-side CG pre-registration is needed.
        const assertions = await listAssertions(contextGraphId, 'wm', { includeCounts: false });
        let noopCount = 0;
        for (const a of assertions) {
          currentAssertion = a.name;
          // PR #710 — thread `subGraph` so sub-graph-scoped assertions hit the correct
          // daemon lookup key `(cg, name, subGraph)`.
          const res = await promoteAssertion(
            contextGraphId,
            a.name,
            a.subGraph ? { subGraphName: a.subGraph } : {},
          );
          if (res.promotedCount === 0) noopCount += 1;
        }
        // Issue #864 — flag the "nothing was actually moved" case so users on the bulk-promote
        // widget aren't lied to by a "Promoted 0 triples" success toast.
        const sharedCount = assertions.length - noopCount;
        if (sharedCount > 0) {
          const tail = noopCount > 0 ? ` (${noopCount} already shared or still committing)` : '';
          return succeeded(`Shared ${sharedCount} complete Knowledge Asset${sharedCount !== 1 ? 's' : ''} to Shared Memory${tail}`);
        }
        return succeeded('No Knowledge Assets were newly shared — all were already in Shared Memory or still committing.');
      },
      (err: any) => {
        const typed = describePromoteError(currentAssertion ?? 'an assertion', err);
        return typed ? typed.message : (err?.message ?? 'Action failed');
      },
    );
  }, [contextGraphId, run]);

  if (count === 0) return null;
  return (
    <LayerActionShell
      title="Share complete Knowledge Assets"
      footnote="Shares each Knowledge Asset as a whole: all of it reaches Shared Working Memory, or none of it does."
      context={<>Shares all eligible complete Working Memory Knowledge Assets in this context graph, including assets that haven’t loaded on this screen.</>}
      outcome={outcome}
    >
      <button
        data-testid="widget-promote-all-btn"
        className="v10-decision-btn ds-btn ds-swm"
        disabled={busy}
        onClick={promote}
      >
        {busy ? '...' : 'Share complete Knowledge Assets'}
      </button>
    </LayerActionShell>
  );
}

/** Says this publish pays the full TRAC fee and offers the primer. Presentation only: the
 *  CTA renders it when `useVmPublishGate`'s `fullFeeConfirmed` is true (nothing tracked and
 *  the shared eligibility read confirmed no signing wallet is on any PCA). */
function PcaFeeNote() {
  return (
    <p className="v10-pca-fee-note" data-testid="pca-fee-note">
      <span>This publish pays the full TRAC fee. A PCA can cut it by up to 75%.</span>
      <PcaPrimerLink />
    </p>
  );
}

/** SWM → VM publish CTA. Consumes the PCA spend-gate (`useVmPublishGate`) for the DANGER
 *  gate + the eligibility chip, and puts the confirmed discount (B8) on its result. */
export function PublishVmWidget({ count, contextGraphId, onComplete, onResult }: LayerActionProps) {
  const { busy, outcome, run } = useLayerAction(onResult, onComplete);
  // Pure-policy hook: gate decision + resolved eligibility. ALL presentation lives here.
  const gate = useVmPublishGate(contextGraphId);
  const verdictId = useId();
  const reasonId = useId();
  // aria-describedby references ONLY targets this component actually renders — chip (verdictId)
  // when a PCA is tracked, reason node (reasonId) when blocked — so it's atomic by construction.
  const describedBy =
    [gate.chipVisible ? verdictId : null, gate.blocked ? reasonId : null].filter(Boolean).join(' ') || undefined;

  const publish = useCallback(() => {
    // The policy gate is aria-disabled (button stays focusable/announceable), not natively
    // disabled, so the click still fires — block the action here.
    if (gate.blocked) return;
    void run(
      async () => {
        // SWM -> VM: publish each shared assertion as ONE Knowledge Asset (Design B) via the
        // per-assertion vm/publish path. No pre-register: the daemon runs preconditions first
        // and only auto-registers on its CG_NOT_REGISTERED retry, so a doomed publish never
        // burns gas.
        const assertions = await listAssertions(contextGraphId, 'swm', { includeCounts: false });
        // Shared batch loop (api.ts publishAssertionsToVm) — uniform partial/error accounting.
        const r = await publishAssertionsToVm(contextGraphId, assertions);
        if (r.published === 0 && assertions.length === 0) return succeeded('Nothing to publish — promote assertions to Shared Memory first.');
        const result = publishOutcome(r, { failedNoun: 'assertion' });
        // B8 (#1365 r3) — the CONFIRMED discount aggregated across the BATCH. Absent → hidden.
        return r.published > 0 ? { ...result, discount: r.convictionCostCovered } : result;
      },
      // Publish-appropriate: the raw message (matches the old catch, which fell through
      // describePromoteError → null for publish errors). Never says "an assertion".
      (err: any) => err?.message ?? 'Action failed',
    );
  }, [contextGraphId, run, gate.blocked]);

  if (count === 0) return null;

  return (
    <LayerActionShell
      title="Publish"
      footnote="Publishes all eligible complete Shared Working Memory Knowledge Assets in this context graph on-chain."
      context={<>Publishes all eligible complete Shared Working Memory Knowledge Assets, including assets that haven’t loaded on this screen. On-chain publishing incurs a cost.</>}
      outcome={outcome}
      extras={
        <>
          {/* S5 — the PCA fall-through chip, fed STRAIGHT from the gate's single eligibility
              read (no prop re-listing). id=verdictId so the button can reference it. Shown
              only when a PCA is tracked. */}
          {gate.chipVisible
            ? <PublishEligibilityChipView {...gate.eligibility} id={verdictId} />
            : gate.fullFeeConfirmed && <PcaFeeNote />}
          {/* SR-only cause for the policy gate — referenced by aria-describedby so the
              announced reason matches the visual state. */}
          {gate.blocked && <span id={reasonId} className="v10-sr-only">{gate.reason}</span>}
        </>
      }
    >
      <button
        data-testid="widget-publish-vm-btn"
        className="v10-decision-btn primary-cta publish-vm ds-btn ds-vm ds-lg"
        // Native `disabled` only for the TRANSIENT busy state; the PERSISTENT policy gate uses
        // aria-disabled so SR/keyboard users keep focus + hear the reason (publish no-ops when
        // blocked). aria-describedby references only rendered targets (describedBy, above).
        disabled={busy}
        aria-disabled={gate.blocked || undefined}
        title={gate.blocked ? gate.reason : undefined}
        aria-describedby={describedBy}
        onClick={publish}
      >
        {busy ? '...' : 'Publish to Verifiable Memory'}
      </button>
    </LayerActionShell>
  );
}

// ─── A layer that shows nothing and is not known to be empty ──

export type LayerUnread = 'loading' | 'unavailable';
export type ReadMemory = Pick<MemoryData, 'layerStatus' | 'loading' | 'error' | 'canRetry' | 'refresh'>;

export function unreadState(memory: ReadMemory, layer: 'wm' | 'swm' | 'vm'): LayerUnread | undefined {
  const status = memory.layerStatus?.[layer] ?? (memory.loading ? 'loading' : memory.error ? 'error' : 'ok');
  return status === 'ok' ? undefined : status === 'loading' ? 'loading' : 'unavailable';
}

/** Said instead of a layer's empty text while it is read, and after a read that failed. */
export function LayerReadState({ layer, state, memory }: {
  layer: 'wm' | 'swm' | 'vm';
  state: LayerUnread;
  memory?: ReadMemory;
}) {
  const { title, trustLevel } = LAYER_CONFIG[layer];
  if (state === 'loading') {
    return (
      <EmptyState
        busy
        compact
        tone={toneForLayer(layer)}
        title={`Loading ${title}…`}
        description={`${layerNoun(layer, 2)} are being read from the ${trustLevel} layer.`}
      />
    );
  }
  return (
    <div className="ds-retry-row ds-center">
      <EmptyState
        compact
        tone={toneForLayer(layer)}
        icon={<LayerGlyph layer={layer} />}
        title={`${title} status unavailable.`}
        description={`This node could not read the ${trustLevel} layer right now.`}
      />
      {memory?.canRetry && <RetryButton disabled={memory.loading} onClick={memory.refresh} />}
    </div>
  );
}

// ─── Horizontal widget strip (stats + types + CTA) for the Entities tab ──

export function LayerWidgetStrip({ layer, entities, entityCount, actionEntityCount = entityCount, tripleCount, contextGraphId, onComplete, readState, memory }: {
  layer: 'wm' | 'swm' | 'vm';
  entities: MemoryEntity[];
  entityCount: number;
  /** Explicit bulk lifecycle scope; may be narrower than the visible entity set. */
  actionEntityCount?: number;
  tripleCount: number;
  contextGraphId?: string;
  onComplete?: () => void;
  /** Set when a zero count does not mean the layer is empty. */
  readState?: LayerUnread;
  memory?: ReadMemory;
}) {
  // Latest promote/publish outcome, lifted from the action widget so the "✓ Promoted
  // N triples" feedback survives that widget unmounting the instant the acted-on layer
  // empties (entityCount → 0) and the strip swaps to the empty state.
  const [lastAction, setLastAction] = useState<LayerOutcome | null>(null);
  const actionResult = lastAction && <div><LayerActionFeedback outcome={lastAction} /></div>;
  if (entityCount === 0) {
    return (
      <div className="v10-layer-widgets-strip empty">
        {actionResult}
        {readState ? <LayerReadState layer={layer} state={readState} memory={memory} /> : (
          <EmptyState
            compact
            tone={toneForLayer(layer)}
            icon={<LayerGlyph layer={layer} />}
            title={`No ${layerNoun(layer, 2).toLowerCase()} yet`}
            description={
              layer === 'wm'
                ? 'Import data or chat with agents to populate Working Memory.'
                : layer === 'swm'
                  ? 'Seal and share complete Knowledge Assets from Working Memory with the team.'
                  : 'Publish complete Knowledge Assets from Shared Working Memory to verify them on-chain.'
            }
          />
        )}
      </div>
    );
  }
  return (
    <div className="v10-layer-widgets-strip">
      <div className="v10-layer-widgets-strip-stats">
        <LayerStatsWidget entities={entities} entityCount={entityCount} triples={tripleCount} layer={layer} />
        <TypeBreakdownWidget entities={entities} />
      </div>
      {(layer === 'wm' || layer === 'swm') && contextGraphId && actionEntityCount > 0 && (
        <div className="v10-layer-widgets-strip-action">
          {layer === 'wm'
            ? <PromoteWidget count={actionEntityCount} contextGraphId={contextGraphId} onComplete={onComplete} onResult={setLastAction} />
            : <PublishVmWidget count={actionEntityCount} contextGraphId={contextGraphId} onComplete={onComplete} onResult={setLastAction} />}
        </div>
      )}
    </div>
  );
}
