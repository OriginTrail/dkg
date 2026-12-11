// A note inside a page, card or form: full border, nested corners and the nested padding
// (DESIGN.md, Feedback states). Text and a button sit on one line; `stack` puts each part
// under the one before.
import React from 'react';

export interface NoteProps extends React.HTMLAttributes<HTMLDivElement> {
  tone?: 'warning' | 'danger' | 'success';
  stack?: boolean;
}

export function Note({ tone = 'warning', stack = false, className, ...rest }: NoteProps): React.ReactElement {
  return <div className={`ds-card-nested ds-note ds-note-${tone}${stack ? ' ds-note-stack' : ''}${className ? ` ${className}` : ''}`} {...rest} />;
}
