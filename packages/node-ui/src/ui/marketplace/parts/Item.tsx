// The building blocks of the section's rows and summaries: a row with its
// status, the reason, and the action that fixes it; a list of facts; a flow
// of steps with the amount at each; and a share bar.
import React from 'react';
import { ChevronRight, Circle } from 'lucide-react';
import { StatusGlyph } from '../../components/ds/Badge.js';
import { copy, type CopyKey } from '../copy.generated.js';

export type Tone = 'success' | 'warning' | 'danger' | 'pending' | 'neutral';

/** A status mark: the status glyph in its colour, or an open circle for a step not taken yet. */
export function Mark({ tone }: { tone: Tone }): React.ReactElement {
  return (
    <span className={`mkt-mark mkt-tone-${tone}`} aria-hidden="true">
      {tone === 'neutral' ? <Circle size={14} /> : <StatusGlyph tone={tone} />}
    </span>
  );
}

/**
 * One row: its mark, its title and status, what it is, why it is in that state
 * (in the status's colour), and the actions that change it.
 */
export function ItemRow({ tone, title, status, children, reason, actions, testId, state }: {
  tone: Tone;
  title: React.ReactNode;
  /** Badges or short states after the title. */
  status?: React.ReactNode;
  /** Lines under the title. */
  children?: React.ReactNode;
  reason?: React.ReactNode;
  actions?: React.ReactNode;
  testId?: string;
  state?: string;
}): React.ReactElement {
  return (
    <div className="mkt-item" data-testid={testId} data-state={state}>
      <Mark tone={tone} />
      <div className="mkt-item-main">
        <div className="mkt-item-title">{title}{status ? <span className="mkt-item-status">{status}</span> : null}</div>
        {children}
        {reason ? <div className={`mkt-item-reason mkt-tone-${tone}`}>{reason}</div> : null}
      </div>
      {actions ? <div className="mkt-item-actions">{actions}</div> : null}
    </div>
  );
}

/** Label and value rows, as a card's facts. */
export function Facts({ rows, testId }: { rows: ReadonlyArray<{ key: CopyKey; value: React.ReactNode; testId?: string }>; testId?: string }): React.ReactElement {
  return (
    <dl className="mkt-facts" data-testid={testId}>
      {rows.map((r) => (
        <div key={r.key} className="mkt-fact" data-testid={r.testId}>
          <dt className="mkt-muted" data-copy={r.key}>{copy(r.key)}</dt>
          <dd>{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Steps from one amount to the next: the label, the amount, and what it is. */
export function StepFlow({ steps, testId }: {
  steps: ReadonlyArray<{ key: CopyKey; value: React.ReactNode; sub: React.ReactNode; tone?: 'strong' | 'quiet' }>;
  testId?: string;
}): React.ReactElement {
  return (
    <ol className="mkt-flowsteps" data-testid={testId}>
      {steps.map((s, i) => (
        <li key={s.key} className={`mkt-flowstep${s.tone === 'strong' ? ' strong' : ''}`}>
          {i > 0 && <ChevronRight size={14} className="mkt-flowstep-arrow" aria-hidden="true" />}
          <span className="mkt-muted mkt-xs" data-copy={s.key}>{copy(s.key)}</span>
          <span className="mkt-flowstep-value">{s.value}</span>
          <span className="mkt-muted mkt-xs">{s.sub}</span>
        </li>
      ))}
    </ol>
  );
}

/** A bar's filled part, `pct` of its width: the section's one width worked out at runtime. */
export function Fill({ pct, className }: { pct: number; className?: string }): React.ReactElement {
  return <i className={className} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />;
}

/** A bar of one share, 0–100, named for screen readers. */
export function ShareBar({ pct, label, tone }: { pct: number; label: string; tone?: 'warn' | 'hit' }): React.ReactElement {
  return (
    <span className={`mkt-sharebar${tone ? ` ${tone}` : ''}`} role="img" aria-label={label}>
      <Fill pct={pct} />
    </span>
  );
}
