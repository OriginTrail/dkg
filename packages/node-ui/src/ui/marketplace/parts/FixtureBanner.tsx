// On the fixture node (fixture-node/vite.config.ts) only: a strip that says the
// pages show sample data and that every action is simulated, with the
// scenario to show and a way to forget what was simulated. The fixture page
// names its scenarios as it loads, so the strip asks for nothing; on a node it
// renders nothing.
import React from 'react';
import { copy, type CopyKey } from '../copy.generated.js';
import { onFixtureNode } from '../api/fixture-mode.js';

declare global {
  interface Window {
    /** The fixture node's scenario and the ones it can show, set by its page. */
    __DKG_FIXTURE_NODE__?: { scenario: string; scenarios: string[] };
  }
}

function control(body: unknown): void {
  void fetch('/api/__fixture', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .catch(() => undefined)
    .then(() => window.location.reload());
}

export function FixtureBanner(): React.ReactElement | null {
  if (!onFixtureNode()) return null;
  const node = window.__DKG_FIXTURE_NODE__;
  return (
    <div className="mkt-fixture" role="note" data-testid="mkt-fixture-banner" data-scenario={node?.scenario ?? ''}>
      <span><strong data-copy="fixture.title">{copy('fixture.title')}</strong>{' '}<span data-copy="fixture.body">{copy('fixture.body')}</span></span>
      {node && (
        <span className="mkt-fork">
          <label className="mkt-xs">
            <span data-copy="fixture.scenario">{copy('fixture.scenario')}</span>{' '}
            <select className="ds-input ds-sm mkt-input" value={node.scenario} data-testid="mkt-fixture-scenario" onChange={(e) => control({ scenario: e.target.value })}>
              {node.scenarios.map((s) => <option key={s} value={s}>{copy(`fixture.scenario.${s}` as CopyKey)}</option>)}
            </select>
          </label>
          <button type="button" className="ds-btn ds-ghost ds-sm" data-testid="mkt-fixture-reset" data-copy="fixture.reset" onClick={() => control({ reset: true })}>{copy('fixture.reset')}</button>
        </span>
      )}
    </div>
  );
}
