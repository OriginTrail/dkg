import { useFetch } from '../hooks.js';
import { bindingLexicalValue as value } from '../query-bindings.js';
import { postQueryDeduped } from '../query-api.js';
import { useAgentsStore } from '../stores/agents.js';
import type { FeedEvent } from './activity-event.js';

import { peerPromotionRequest } from './peer-promotion-query.js';
export { peerPromotionQuery } from './peer-promotion-query.js';

export async function peerPromotions(contextGraphId: string, peer: string) {
  const { result } = await postQueryDeduped(peerPromotionRequest(contextGraphId, peer));
  const events: FeedEvent[] = [];
  for (const row of result.bindings ?? []) {
    const eventUri = value(row.op);
    const agentUri = value(row.agent);
    const subjectUri = value(row.subject);
    const publishedAt = value(row.ts);
    if (!eventUri || !agentUri || !subjectUri || !publishedAt) continue;
    events.push({
      eventUri, agentUri, subjectUri, publishedAt, kind: 'promoted',
      subGraph: value(row.subGraph),
    });
  }
  return events;
}

export function usePeerPromotions(contextGraphId: string | undefined) {
  const peer = useAgentsStore(s => s.nodeStatus?.peerId);
  return useFetch(
    () => peerPromotions(contextGraphId!, peer!), [contextGraphId, peer], 0,
    { enabled: Boolean(contextGraphId && peer), scope: JSON.stringify([contextGraphId, peer]), retention: 'scope' },
  );
}
