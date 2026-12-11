// A card that holds a heading, text, rows and forms. It owns the surface, the padding
// and the space between its parts, so a page can't set its own (DESIGN.md, Card padding).
// A card whose header or table reaches its edges pads its parts instead: `ds-card`.
import React from 'react';

export interface CardProps extends React.HTMLAttributes<HTMLElement> {
  /** The element, when a section or form says more than a div. */
  as?: 'div' | 'section' | 'article' | 'form';
}

export function Card({ as: Tag = 'div', className, ...rest }: CardProps): React.ReactElement {
  return <Tag className={`ds-card ds-card-stack${className ? ` ${className}` : ''}`} {...rest} />;
}
