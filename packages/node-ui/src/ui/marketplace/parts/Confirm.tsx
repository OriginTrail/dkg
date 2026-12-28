// Two kinds of confirmation every page shares. A destructive action states its
// consequence before the click that does it. A change that could also apply to
// the running epoch asks when it starts: from the next epoch, which pays
// nothing now (chosen to begin with), or now as well, which names what it
// pays, from where, and that it is not refunded.
import React, { useState } from 'react';
import { copy, type CopyKey } from '../copy.generated.js';

type Vars = Record<string, string | number>;
type Tone = 'danger' | 'secondary';

/** A destructive action a row asks about before doing it. */
export interface Ask { testId: string; label: CopyKey; consequence: CopyKey; confirm: CopyKey; vars?: Vars; tone?: Tone; run: () => void }

/** What a row shows for an Ask: the button for its actions, or, while it asks, the consequence for its `below`. */
export interface Asked { button: React.ReactNode; below: React.ReactNode }

/**
 * The asking for a set of rows, one open at a time. `ask(key, a)` gives a row both parts for
 * the action named by `key` (such as the service and what's done to it): the button until it's
 * pressed, then the consequence until Cancel or the confirm button, which runs the action once.
 */
export function useAsk(): (key: string, a: Ask | null, busy?: boolean) => Asked {
  const [open, setOpen] = useState<string | null>(null);
  return (key, a, busy = false) => {
    if (!a) return { button: null, below: undefined };
    return open === key
      ? { button: null, below: <AskConsequence ask={a} onDone={() => setOpen(null)} /> }
      : { button: <AskButton ask={a} busy={busy} onAsk={() => setOpen(key)} />, below: undefined };
  };
}

/** The first step on its own: the button that asks. Nothing happens on the click but the asking. */
export function AskButton({ ask, busy = false, onAsk }: { ask: Ask; busy?: boolean; onAsk: () => void }): React.ReactElement {
  const { testId, label, vars = {}, tone = 'danger' } = ask;
  return (
    <button type="button" className={tone === 'danger' ? 'ds-btn ds-danger' : 'ds-btn'} data-testid={testId} data-copy={label} disabled={busy} onClick={onAsk}>
      {busy ? copy('state.working') : copy(label, vars)}
    </button>
  );
}

/** The second step for a row's `below`: the consequence of an Ask, with Cancel and the button that does it. */
export function AskConsequence({ ask, onDone }: { ask: Ask; onDone: () => void }): React.ReactElement {
  const { run, ...rest } = ask;
  return <Consequence {...rest} onCancel={onDone} onConfirm={() => { onDone(); run(); }} />;
}

/**
 * A destructive action in two steps: the button, then its consequence with the
 * button that does it and Cancel, in place. Nothing happens on the first click. A row
 * uses useAsk instead, so the consequence goes under the row.
 */
export function DestructiveAction({ label, consequence, vars = {}, confirm, onConfirm, busy = false, testId, tone = 'danger' }: {
  label: CopyKey;
  consequence: CopyKey;
  vars?: Vars;
  /** The button that does it, under the consequence. */
  confirm: CopyKey;
  onConfirm: () => void;
  busy?: boolean;
  testId: string;
  /** `secondary` for an action that can be undone, such as a pause: its consequence is still said first. */
  tone?: Tone;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const ask: Ask = { testId, label, consequence, confirm, vars, tone, run: onConfirm };
  return open ? <AskConsequence ask={ask} onDone={() => setOpen(false)} /> : <AskButton ask={ask} busy={busy} onAsk={() => setOpen(true)} />;
}

/** The second step by itself: the consequence, Cancel and the button that does it. A table shows it under its rows, where it has the width. */
export function Consequence({ label, consequence, vars = {}, confirm, onConfirm, onCancel, testId, tone = 'danger' }: {
  label: CopyKey; consequence: CopyKey; vars?: Vars; confirm: CopyKey; onConfirm: () => void; onCancel: () => void; testId: string; tone?: 'danger' | 'secondary';
}): React.ReactElement {
  return (
    <div className={tone === 'danger' ? 'mkt-consequence' : 'mkt-consequence mkt-consequence--undo'} role="group" aria-label={copy(label, vars)} data-testid={`${testId}-confirm`}>
      <p className="mkt-sm" data-copy={consequence}>{copy(consequence, vars)}</p>
      <div className="mkt-fork">
        <button type="button" className="ds-btn" data-copy="ctl.cancel" onClick={onCancel}>{copy('ctl.cancel')}</button>
        <button type="button" className={tone === 'danger' ? 'ds-btn ds-danger' : 'ds-btn'} data-testid={`${testId}-yes`} data-copy={confirm} onClick={onConfirm}>{copy(confirm, vars)}</button>
      </div>
    </div>
  );
}

export type StartChoice = 'next' | 'now';

/**
 * When a change starts. `next` pays nothing now and leaves the running epoch as
 * it is; `now` also changes the running epoch, at the cost it names. `now` is
 * only offered with its cost, and never chosen for the user.
 */
export function StartChoiceField({ value, onChange, running, next, now, testId = 'mkt-start-choice' }: {
  value: StartChoice;
  onChange: (c: StartChoice) => void;
  running: number;
  next: number;
  /** What adding it now pays, from where, and for how long; absent when the running epoch can't change. */
  now?: { cost: string; source: string; left: string } | null;
  testId?: string;
}): React.ReactElement {
  const option = (id: StartChoice, title: CopyKey, body: CopyKey, vars: Vars, amount?: string) => (
    <label key={id} className={`mkt-choice${value === id ? ' on' : ''}`} data-testid={`${testId}-${id}`}>
      <input type="radio" name={testId} checked={value === id} onChange={() => onChange(id)} />
      <span className="mkt-choice-text">
        <strong data-copy={title}>{copy(title, vars)}</strong>
        <span className="mkt-muted mkt-xs" data-copy={body}>{copy(body, vars)}</span>
      </span>
      {amount ? <span className="mkt-figure mkt-sec" data-copy="start.now.amount">{copy('start.now.amount', { cost: amount })}</span> : null}
    </label>
  );
  return (
    <div className="mkt-choices" role="radiogroup" aria-label={copy('start.label')} data-testid={testId}>
      {option('next', 'start.next.title', 'start.next.body', { next, running })}
      {now ? option('now', 'start.now.title', 'start.now.body', { running, ...now }, now.cost) : null}
    </div>
  );
}
