import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

/** Trial branch only: one line for each confirmation, in the node's own folder. */
export function loadTrace(event: Record<string, unknown>): void {
  const home = process.env.DKG_HOME;
  if (!home) return;
  try { appendFileSync(join(home, 'load-trace.jsonl'), `${JSON.stringify({ at: Date.now(), ...event })}\n`); } catch { /* a missing line shows in the counts */ }
}
