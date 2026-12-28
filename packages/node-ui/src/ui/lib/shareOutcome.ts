// What sharing Working Memory assets came to, as one outcome line. The assertion lists and
// the Working Memory widget share through here, so they go through the whole list alike and
// say the same about a share that the node is still completing.
import { describePromoteError, promoteAssertion } from '../api.js';
import { OutcomeUnknownError } from '../http.js';
import { failed, pending, succeeded, succeededWithWarning, type ActionOutcome } from './actionOutcome.js';

export interface ShareItem { name: string; subGraph?: string }

/** A refused share: a note while the node completes it by itself, otherwise a failure. */
export function refusedShareOutcome(name: string, err: unknown): ActionOutcome {
  const typed = describePromoteError(name, err);
  if (typed?.kind === 'running') return pending(typed.message);
  return failed(typed?.message ?? (err as Error | undefined)?.message ?? 'Action failed');
}

const label = (item: ShareItem) => (item.subGraph ? `${item.name} in ${item.subGraph}` : item.name);
const assets = (n: number) => `${n} complete Knowledge Asset${n === 1 ? '' : 's'}`;
/** The first three names, and how many more there are. */
const names = (items: ShareItem[]) => items.slice(0, 3).map(label).join(', ') + (items.length > 3 ? ` and ${items.length - 3} more` : '');

/**
 * Share each asset, one after the other. One that is refused doesn't keep the rest from
 * being sent; the outcome then says what was shared, what is still being shared and what
 * failed, with the first reason. `noop` is set when nothing was refused and nothing new
 * was shared.
 */
export async function shareAll(contextGraphId: string, items: ShareItem[]): Promise<ActionOutcome & { noop?: boolean }> {
  let shared = 0;
  let unchanged = 0;
  const running: ShareItem[] = [];
  const unanswered: ShareItem[] = [];
  const refused: ShareItem[] = [];
  let reason = '';
  for (const item of items) {
    try {
      const res = await promoteAssertion(contextGraphId, item.name, item.subGraph ? { subGraphName: item.subGraph } : {});
      if (res.promotedCount === 0) unchanged += 1;
      else shared += 1;
    } catch (err) {
      const outcome = refusedShareOutcome(item.name, err);
      if (outcome.tone === 'pending') running.push(item);
      else if (err instanceof OutcomeUnknownError) unanswered.push(item);
      else {
        reason ||= outcome.text;
        refused.push(item);
      }
    }
  }
  const unchangedNote = unchanged > 0 ? ` (${unchanged} already shared or still committing)` : '';
  if (running.length + unanswered.length + refused.length === 0) {
    return shared > 0
      ? succeeded(`Shared ${assets(shared)} to Shared Memory${unchangedNote}.`)
      : { ...succeeded('No Knowledge Assets were newly shared — all were already in Shared Memory or still committing.'), noop: true };
  }
  const text = [
    shared + unchanged > 0 ? `Shared ${assets(shared)} to Shared Memory${unchangedNote}.` : '',
    running.length > 0
      ? `Still being shared: ${names(running)}. The node completes this by itself: refresh in a minute, and don’t publish before it is in Shared Memory.`
      : '',
    unanswered.length > 0 ? `No answer in time: ${names(unanswered)}. The node may still complete this: refresh before you share again.` : '',
    refused.length > 0 ? `Could not be shared: ${names(refused)}. ${refused.length > 1 ? 'First reason: ' : ''}${reason}` : '',
  ].filter(Boolean).join(' ');
  if (refused.length === items.length) return failed(text);
  return refused.length + unanswered.length > 0 ? succeededWithWarning(text, true) : pending(text);
}
