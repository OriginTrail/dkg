// Copies a value (an address) to the clipboard, and says so for a moment.
import React, { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import { copy, type CopyKey } from '../copy.generated.js';

export function CopyButton({ value, label = 'ctl.copy.address', testId }: { value: string; label?: CopyKey; testId?: string }): React.ReactElement {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return undefined;
    const t = setTimeout(() => setDone(false), 2_000);
    return () => clearTimeout(t);
  }, [done]);
  const run = () => {
    try {
      void navigator.clipboard?.writeText(value).then(() => setDone(true), () => undefined);
    } catch {
      // No clipboard here: the address stays on show to copy by hand.
    }
  };
  return (
    <button type="button" className="ds-btn" data-testid={testId} data-copy={done ? 'ctl.copied' : label} title={value} onClick={run}>
      <Copy size={14} aria-hidden="true" />{done ? copy('ctl.copied') : copy(label)}
    </button>
  );
}
