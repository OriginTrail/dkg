// A page's sub-pages, as a sub-bar of underline tabs inside the page
// (DESIGN.md · Navigation): where you are on the page, not a place of its own.
import React from 'react';
import { copy, type CopyKey } from '../copy.generated.js';

export function SubTabs<T extends string>({ tabs, value, onChange, label, testId }: {
  tabs: ReadonlyArray<{ id: T; key: CopyKey; count?: number }>;
  value: T;
  onChange: (id: T) => void;
  /** The bar's name for screen readers. */
  label: CopyKey;
  testId?: string;
}): React.ReactElement {
  return (
    <div className="mkt-tabs" role="tablist" aria-label={copy(label)} data-testid={testId}>
      {tabs.map((t) => (
        <button key={t.id} type="button" role="tab" aria-selected={value === t.id} className={value === t.id ? 'ds-tab active' : 'ds-tab'}
          data-testid={`mkt-subtab-${t.id}`} data-copy={t.key} onClick={() => onChange(t.id)}>
          {copy(t.key)}
        </button>
      ))}
    </div>
  );
}
