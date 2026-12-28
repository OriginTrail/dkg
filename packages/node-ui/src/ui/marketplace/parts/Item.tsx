// What the section's summaries share: facts labelled from the text table, a flow of
// steps with the amount at each, and a share bar. Rows are the shared ItemRow.
import React from 'react';
import { ChevronRight } from 'lucide-react';
import { Facts as FactList } from '../../components/ds/Facts.js';
import { copy, type CopyKey } from '../copy.generated.js';

/** A card's facts, with each label from the text table. */
export function Facts({ rows, testId }: { rows: ReadonlyArray<{ key: CopyKey; value: React.ReactNode; testId?: string }>; testId?: string }): React.ReactElement {
  return <FactList testId={testId} rows={rows.map((r) => ({ id: r.key, label: <span data-copy={r.key}>{copy(r.key)}</span>, value: r.value, testId: r.testId }))} />;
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
