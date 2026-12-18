import type { AssertionLifecycleEvent } from './useAssertionLifecycleEvents.js';

/** The event identifies a transition. The subject can recur across many transitions. */
export interface FeedEvent {
  eventUri: string;
  shareOperationId?: string;
  subjectUri: string;
  label?: string;
  kind: 'created' | 'promoted';
  agentUri: string;
  unverified?: true;
  publishedAt: string;
  timeSource?: 'finalized';
  subGraph?: string;
  entityCount?: number;
}

export function assertionFeedEvent({ assertionUri, assertionName, ...event }: AssertionLifecycleEvent): FeedEvent {
  return { ...event, subjectUri: assertionUri, label: assertionName };
}

/** Local lifecycle rows carry the asset label and exact time. Only a
 * shared operation ID in the same graph scope identifies the same share. */
export function mergeActivity(local: FeedEvent[], peer: FeedEvent[]): FeedEvent[] {
  const seen = new Set<string>();
  return [...local, ...peer].filter(row => {
    if (row.kind !== 'promoted' || !row.shareOperationId) return true;
    const key = JSON.stringify([row.subGraph ?? '', row.shareOperationId]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
