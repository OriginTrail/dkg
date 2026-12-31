// Label and value rows in a card, such as a node's stake and fee.
import React from 'react';

export interface Fact {
  id: string;
  label: React.ReactNode;
  value: React.ReactNode;
  testId?: string;
}

export function Facts({ rows, testId }: { rows: readonly Fact[]; testId?: string }): React.ReactElement {
  return (
    <dl className="ds-facts" data-testid={testId}>
      {rows.map((r) => (
        <div key={r.id} className="ds-fact" data-testid={r.testId}>
          <dt>{r.label}</dt>
          <dd>{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}
