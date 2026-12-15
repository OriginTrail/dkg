// The Playground for a knowledge service: a saved query takes its
// parameters, a program a JSON list of inputs. Each run is one paid call
// through the gateway, from the query budget: its answer as a table (a saved
// query's rows) or as JSON, what it cost, and why the node picked its seller.
import React, { useState } from 'react';
import { copy } from '../../copy.generated.js';
import type { Fx, Service } from '../../api/types.js';
import type { CallRunAnswer } from '../../api/pending-types.js';
import { fmtTrac } from '../../amounts.js';
import { sellerName } from '../../shared.js';
import { ErrorBubble, RouteLine } from './Lines.js';
import { UnitPrice } from '../browse/bits.js';
import type { SendError } from './pageKey.js';

export interface CallRun { id: number; inputs: unknown; answer?: CallRunAnswer; error?: SendError }

/** A program's inputs as typed: a JSON list, or null. */
function listOf(text: string): unknown[] | null {
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** A saved query's rows, when the answer is a list of flat records. */
function rowsOf(output: unknown): Array<Record<string, unknown>> | null {
  const rows = (output as { bindings?: unknown } | null)?.bindings;
  if (!Array.isArray(rows) || rows.length === 0 || !rows.every((r) => r && typeof r === 'object' && !Array.isArray(r))) return null;
  return rows as Array<Record<string, unknown>>;
}

function Output({ output }: { output: unknown }): React.ReactElement {
  const rows = rowsOf(output);
  if (!rows) return <pre className="mkt-json" data-testid="mkt-call-json" data-copy="_data">{JSON.stringify(output, null, 2)}</pre>;
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return (
    <div className="ds-table-scroll">
      <table className="data-table" data-testid="mkt-call-rows">
        <thead><tr>{cols.map((c) => <th key={c} data-copy="_data">{c}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}>{cols.map((c) => <td key={c} className="mkt-mono" data-copy="_data">{String(r[c] ?? '')}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

export function CallPanel({ service, fx, busy, runs, names, onRun, onStop }: {
  service: Service;
  fx: Fx;
  busy: boolean;
  runs: CallRun[];
  names: ReadonlyMap<number, string | null>;
  onRun: (inputs: unknown) => void;
  onStop: () => void;
}): React.ReactElement {
  const call = service.call;
  const params = call?.parameters ?? [];
  const operation = call?.kind === 'graph-operation';
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(params.map((p) => [p.name, p.defaultValue !== undefined ? String(p.defaultValue) : ''])));
  const [list, setList] = useState('["aspirin", "warfarin"]');
  const parsed = operation ? listOf(list) : null;
  const missing = !operation && params.some((p) => p.required && !values[p.name]?.trim());
  const blockedKey = operation ? (parsed ? null : 'play.call.list.bad') : missing ? 'play.call.missing' : null;
  const run = () => { if (!blockedKey && !busy) onRun(operation ? parsed : Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.trim()]))); };
  return (
    <div className="mkt-callpanel" data-testid="mkt-call-panel" data-kind={call?.kind ?? 'unknown'}>
      <p className="mkt-sec mkt-sm" data-copy={operation ? 'play.call.about.program' : 'play.call.about.query'}>
        {copy(operation ? 'play.call.about.program' : 'play.call.about.query', { name: call?.name ?? service.label, graph: call?.contextGraphId ?? '' })}{' '}
        <UnitPrice price={service.priceMin} unit="call" fx={fx} from={service.priceMin !== service.priceMax} />
      </p>
      <div className="mkt-chat">
        {runs.length === 0 && <div className="mkt-muted mkt-xs" data-copy="play.call.empty">{copy('play.call.empty')}</div>}
        {runs.map((r) => (
          <div key={r.id} className="mkt-callrun" data-testid="mkt-call-run-result">
            <div className="mkt-bubble user mkt-mono" data-copy="_data">{JSON.stringify(r.inputs)}</div>
            {r.error && <ErrorBubble error={r.error} />}
            {r.answer && (
              <>
                <Output output={r.answer.output} />
                <div className="mkt-muted mkt-xs" data-testid="mkt-call-served" data-copy="play.call.served">
                  {copy('play.call.served', { seller: sellerName(r.answer.marketplace.seller), trac: fmtTrac(r.answer.marketplace.value), left: fmtTrac(r.answer.marketplace.budgetLeft) })}
                </div>
                <RouteLine route={r.answer.marketplace.route} unit="call" names={names} />
              </>
            )}
          </div>
        ))}
      </div>
      {operation ? (
        <label className="mkt-field mkt-field--stack">
          <span data-copy="play.call.inputs">{copy('play.call.inputs')}</span>
          <textarea className="ds-input mkt-input mkt-mono" rows={3} value={list} onChange={(e) => setList(e.target.value)} data-testid="mkt-call-inputs" aria-invalid={!parsed} />
        </label>
      ) : params.map((p) => (
        <label key={p.name} className="mkt-field">
          <span data-copy="_data">{p.label ?? p.name}</span>
          <input className="ds-input mkt-input" value={values[p.name] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [p.name]: e.target.value }))}
            onKeyDown={(e) => { if (e.key === 'Enter') run(); }} data-testid={`mkt-call-param-${p.name}`} placeholder={p.description} />
        </label>
      ))}
      <div className="mkt-fork">
        {busy
          ? <button type="button" className="ds-btn" data-testid="mkt-play-stop" data-copy="play.stop" onClick={onStop}>{copy('play.stop')}</button>
          : <button type="button" className="ds-btn ds-primary" data-testid="mkt-call-run" data-copy="play.call.run" disabled={!!blockedKey} title={blockedKey ? copy(blockedKey) : undefined} onClick={run}>{copy('play.call.run')}</button>}
        {blockedKey && <span className="mkt-muted mkt-xs" data-copy={blockedKey}>{copy(blockedKey)}</span>}
      </div>
    </div>
  );
}
