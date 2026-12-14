// A row in a card: its status mark, its title and status, what it is, why it's in that
// state, and the actions that change it. The row owns its spacing, its dividing line and
// where its buttons go: beside the text, or under it when there's no room. Under all of it
// is a full-width area for something an action opens, such as a confirmation.
import React, { createContext, useContext, useState } from 'react';
import { Circle } from 'lucide-react';
import { StatusGlyph } from './Badge.js';

export type ItemTone = 'success' | 'warning' | 'danger' | 'pending' | 'neutral';

/** A status mark: the status glyph in its colour, or an open circle for a step not taken yet. */
export function ItemMark({ tone }: { tone: ItemTone }): React.ReactElement {
  return (
    <span className={`ds-item-mark ds-text-${tone}`} aria-hidden="true">
      {tone === 'neutral' ? <Circle size={14} /> : <StatusGlyph tone={tone} />}
    </span>
  );
}

const BelowSlot = createContext<HTMLElement | null>(null);

/**
 * The row's full-width area, for an action inside the row to show what it opens (put it there
 * with createPortal). Null outside a row, where the action shows it in place.
 */
export const useItemRowBelow = (): HTMLElement | null => useContext(BelowSlot);

export function ItemRow({ tone, title, status, children, reason, actions, testId, state }: {
  tone: ItemTone;
  title: React.ReactNode;
  /** Badges or short states after the title. */
  status?: React.ReactNode;
  /** Lines under the title. */
  children?: React.ReactNode;
  /** Why it's in that state, in the status's colour. */
  reason?: React.ReactNode;
  actions?: React.ReactNode;
  testId?: string;
  state?: string;
}): React.ReactElement {
  const [below, setBelow] = useState<HTMLElement | null>(null);
  return (
    <div className="ds-item" data-testid={testId} data-state={state}>
      <ItemMark tone={tone} />
      <div className="ds-item-main">
        <div className="ds-item-title">{title}{status ? <span className="ds-item-status">{status}</span> : null}</div>
        {children}
        {reason ? <div className={`ds-item-reason ds-text-${tone}`}>{reason}</div> : null}
      </div>
      {actions ? <div className="ds-item-actions"><BelowSlot.Provider value={below}>{actions}</BelowSlot.Provider></div> : null}
      {actions ? <div className="ds-item-below" ref={setBelow} /> : null}
    </div>
  );
}
